import type { Client } from '@libsql/client/web';
import { actorDataScope } from '../auth/dataScope.ts';
import { loadUserAuth } from '../auth/rbac.ts';
import { projects, rows, tasks, permissions, type Actor } from '../projects/read.ts';
import { projectActions } from '../projects/actions.ts';
import { sampleNumber } from '../projects/sample.ts';
import { eatDateString } from '../time.ts';
import { workOrderPath } from '../workOrderPath.ts';
import { kinds, loadPolicy, loadTasks, modules, readTask, type Task } from '../workflow/monitor.ts';
import { label } from '../workflow/presentation.ts';
import { recipients } from '../workflow/alerts.ts';
import { staffCopies } from './distribution.ts';
import { emailSettings, type EmailPolicy } from './emailPolicy.ts';
import {
  fingerprint,
  projectSteps,
  reminder,
  started,
  summaries,
  targets,
  type Step,
} from './schedule.ts';
import { dueLabel, type Mail, type Item } from './renderEmail.ts';
import type { OutboundNotification } from './channels/types.ts';

const display: Record<string, string> = {
  service_request: 'Service request',
  work_order: 'Work order',
  pm_schedule: 'Maintenance schedule',
  pm_occurrence: 'Maintenance visit',
  rfq: 'RFQ',
  lpo: 'LPO',
  work_cost: 'Cost',
  bill: 'Bill',
  asset_transfer: 'Asset transfer',
  mileage: 'Mileage claim',
};
const workForms: Record<string, string> = {
  CONTRACTOR_NOTIFIED: 'respond-order',
  CONTRACTOR_ACCEPTED: 'assign-technician',
  TECH_ASSIGNED: 'assignment-decision',
  TECH_ACCEPTED: 'safety-arrival',
  TECH_ONSITE: 'start-work',
  IN_PROGRESS: 'complete-job',
  WORK_DONE_PENDING_CONFIRM: 'review-work',
};
function actionPath(t: Task, portal: OutboundNotification['portal'], requestId: string) {
  const id = encodeURIComponent(t.id);
  if (t.kind === 'work_order') {
    if (t.code === 'CREATED' && requestId && t.permission === 'workorder.assign')
      return '/requests/' + encodeURIComponent(requestId) + '#review-assignment';
    const section = t.permission === 'arrival.confirm' ? 'confirm-arrival' : workForms[t.code];
    return workOrderPath(t.id, portal) + (section ? '#' + section : '');
  }
  if (t.kind === 'service_request')
    return t.href + (t.code === 'OPEN' ? '#triage' : '#replacement');
  if (t.kind === 'lpo' && !portal) return t.href + '#lpo-actions';
  if (t.kind === 'rfq') {
    if (portal === 'contractor') return '/contractor/rfqs/' + id + '#quote-form-head';
    if (t.code === 'SENT_TO_PROCUREMENT') return '/procurement/approvals?focus=' + id;
    return (
      t.href +
      (t.permission === 'rfq.submit'
        ? '#submit-rfq'
        : t.status === 'Awaiting release'
          ? '#release-rfq'
          : t.awaitingQuotes
            ? '#rfq-invites'
            : '#rfq-quotes')
    );
  }
  if (t.kind === 'bill') {
    if (t.permission === 'payment.record') return '/payments?focus=' + id;
    return (
      t.href +
      (t.vendor
        ? t.action.startsWith('Attach')
          ? '#bill-costs'
          : t.action.startsWith('Record')
            ? '#invoice-no'
            : '#submit-bill'
        : '#bill-decide')
    );
  }
  if (t.kind === 'work_cost')
    return (
      t.href +
      (t.vendor ? (t.action.startsWith('Submit') ? '#submit-cost' : '#cost-items') : '#cost-decide')
    );
  if (t.kind === 'asset_transfer') return t.href + '#transfer-actions';
  if (t.kind === 'pm_schedule') return t.href + '#schedule-review';
  if (t.kind === 'pm_occurrence' && t.permission === 'pm.allocate') return t.href + '#allocate';
  return t.href;
}

async function digest(
  db: Client,
  actor: Actor,
  org: string,
  now: Date,
  p: EmailPolicy,
  mode: string,
): Promise<Mail | null> {
  if (
    !actor.roles.includes('ENGINEERING_MANAGER') ||
    !actor.perms.includes('reports.view') ||
    !summaries(p, now).includes(mode)
  )
    return null;
  const selected = kinds.filter((k) => actor.perms.includes(modules[k][1]));
  const pending = await loadTasks(db, actor.orgId, selected, await loadPolicy(db, actor.orgId));
  const items: Item[] = pending.map((t) => {
    const own =
      actor.perms.includes(t.permission) &&
      !t.vendor &&
      !t.tech &&
      !t.awaitingQuotes &&
      (!t.person || t.person === actor.userId) &&
      t.except !== actor.userId;
    if (
      t.kind === 'service_request' &&
      t.code === 'OPEN' &&
      !t.routed &&
      actor.perms.includes('engineer_assignments.manage')
    )
      return { ...t, href: t.href + '#engineering-queue', action: 'Assign an engineer' };
    if (
      own &&
      ['service_request', 'pm_schedule', 'pm_occurrence', 'lpo', 'asset_transfer'].includes(t.kind)
    )
      return { ...t, href: actionPath(t, undefined, '') };
    return t;
  });
  if (
    p.projects &&
    actor.perms.includes('engineer_assignments.manage') &&
    actor.perms.includes('workorder.view')
  )
    items.push(
      ...(await projectSteps(db, actor.orgId)).filter(
        (t) => !t.costId || actor.perms.includes('cost.approve'),
      ),
    );
  if (!items.length) return null;
  const time = (t: Item) => (t.due ? Date.parse(t.due) : Infinity);
  items.sort((a, b) => time(a) - time(b));
  const weekly = mode === 'weekly';
  const approaching = items.filter(
    (t) => time(t) >= now.getTime() && time(t) < now.getTime() + 7 * 86400000,
  ).length;
  return {
    org,
    category: weekly ? 'Weekly summary' : 'Daily summary',
    heading: 'Pending engineering actions',
    instruction: weekly
      ? `${approaching} due in the next seven days. Review overdue work and confirm owners.`
      : 'Review the next steps and follow up with the people listed below.',
    tag: dueLabel(now.toISOString()),
    digest: { items, asOf: now },
    href: '/actions?view=operations',
    label: 'Review pending work',
  };
}

async function projectMail(
  db: Client,
  actor: Actor,
  n: OutboundNotification,
  org: string,
  p: EmailPolicy,
  step?: Step,
  escalation = false,
): Promise<Mail | null> {
  if (!p.projects || !n.entityId) return null;
  const [project] = await projects(db, actor, n.entityId);
  if (!project || project.project_no === sampleNumber) return null;
  const costId =
    step?.kind === 'project'
      ? step.costId
      : n.templateKey?.startsWith('project.cost.')
        ? n.templateKey.split('.')[2]
        : undefined;
  const taskId =
    step?.kind === 'project' ? step.taskId : !costId ? n.templateKey?.split('.')[2] : undefined;
  if (costId) {
    if (!permissions(actor, project).financial) return null;
    const cost = await db.execute({
      sql: "SELECT 1 FROM project_internal_costs WHERE org_id=? AND project_id=? AND id=? AND state='Pending'",
      args: [actor.orgId, project.id, costId],
    });
    if (!cost.rows.length) return null;
  }
  const task = taskId
    ? (await tasks(db, actor, n.entityId)).find((t) => t.id === taskId)
    : undefined;
  if (taskId && !task) return null;
  const state = costId ? 'Pending' : (task?.state ?? project.state);
  const finished =
    ['Complete', 'Cancelled'].includes(state) || ['Complete', 'Cancelled'].includes(project.state);
  if ((step || p.suppressClosed) && finished) return null;
  const base = '/projects/' + project.id;
  const href = costId
    ? base + '?tab=costs#cost-' + costId
    : task
      ? base + '?tab=tasks#t-' + task.id
      : base;
  const action = (await projectActions(db, actor)).find((a) =>
    task || costId ? a.href === href : a.href.startsWith(base + '?tab=handover'),
  );
  if (step && !escalation && !action) return null;
  const act = !escalation && action;
  return {
    org,
    category: 'Project',
    heading: project.project_no + ' · ' + (task?.title ?? project.name),
    tag: escalation ? 'ESCALATION' : act ? 'ACTION REQUIRED' : 'PROJECT UPDATE',
    instruction: escalation
      ? 'Follow up with ' + step?.owner + ' about this milestone.'
      : act
        ? act.action + ' for ' + project.name + '.'
        : (n.subject ?? 'Review the latest project update.'),
    details: [
      ['Project', project.name],
      ['Status', state],
      ['Responsible', step?.owner ?? (act ? 'You' : project.manager)],
      ['Deadline', dueLabel((task?.end_day ?? project.end_day) + 'T23:59:59+03:00')],
    ],
    label: act ? act.action : costId ? 'View cost' : task ? 'View task' : 'View project',
    href: act ? act.href : (step?.href ?? href),
  };
}

async function contextFor(db: Client, org: string, kind: string, id: string) {
  const work = kind === 'work_order';
  if (!work && kind !== 'service_request') return null;
  const [record] = await rows<Record<string, string>>(
    db,
    `SELECT s.name location,s.station_manager_id stationUser,a.name asset,a.tag,
  r.issue,r.assigned_engineer_id engineer,r.priority,r.id requestId,
  ${work ? 'w.contractor_id vendor,w.technician_id tech,w.status,w.wo_no ref' : 'r.status,r.request_no ref'}
  FROM ${work ? 'work_orders w LEFT JOIN service_requests r ON r.org_id=w.org_id AND r.id=w.request_id' : 'service_requests r'}
  JOIN stations s ON s.id=${work ? 'w' : 'r'}.station_id AND s.org_id=${work ? 'w' : 'r'}.org_id
  LEFT JOIN assets a ON a.org_id=s.org_id AND a.id=${work ? 'coalesce(w.asset_id,r.asset_id)' : 'r.asset_id'}
  WHERE ${work ? 'w' : 'r'}.org_id=? AND ${work ? 'w' : 'r'}.id=? AND ${work ? 'w' : 'r'}.deleted_at IS NULL`,
    org,
    id,
  );
  return record;
}

// Rebuild from live, authorised data after the queue claim, including retries and
// quiet-hour delays. A stale action must never turn into an email for another stage.
export async function prepareEmail(
  db: Client,
  n: OutboundNotification,
  row: Record<string, unknown>,
  now: Date,
  address = '',
) {
  const settings = await emailSettings(db, n.orgId);
  const mail = await buildMail(db, n, row, now, settings);
  if (!mail || !address || !settings.channel || !settings.configured) return mail;
  n.mail = mail;
  const external = !!(row.recipient_contractor_id || row.recipient_technician_id);
  const cc = await staffCopies(db, n, address, settings.policy, external);
  if (cc.length) mail.cc = cc;
  return mail;
}

async function buildMail(
  db: Client,
  n: OutboundNotification,
  row: Record<string, unknown>,
  now: Date,
  settings: Awaited<ReturnType<typeof emailSettings>>,
): Promise<Mail | null> {
  const key = n.templateKey ?? '',
    orgId = n.orgId,
    id = n.entityId ?? '';
  const type = row.recipient_contractor_id
    ? 'contractor'
    : row.recipient_technician_id
      ? 'technician'
      : 'user';
  const to = String(row['recipient_' + type + '_id'] ?? '');
  const table = type === 'user' ? 'users' : type === 'contractor' ? 'contractors' : 'technicians';
  const [active] = await rows<{ name: string }>(
    db,
    `SELECT o.name FROM organisations o JOIN ${table} u ON u.org_id=o.id
   WHERE o.status='ACTIVE' AND o.deleted_at IS NULL AND o.id=? AND u.id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL`,
    orgId,
    to,
  );
  if (!active) return null;
  const org = active.name.replace(/\s+group$/i, '');
  const { policy: p, channel, configured } = settings;
  const scheduled = key.startsWith('scheduled.');
  const mode = scheduled ? key.slice(10) : '';
  const running = channel && started(p, now);
  if (scheduled && !running) return null;
  // An organisation using the new scheduler must never fall back to the old
  // email schedule before launch or while paused. In-app and SMS are separate.
  if (key.startsWith('workflow.') && configured) return null;
  const actor =
    type === 'user' ? { orgId, userId: to, ...(await loadUserAuth(db, orgId, to)) } : null;
  if (mode === 'daily' || mode === 'weekly') {
    if (!actor || n.body !== eatDateString(now)) return null;
    const summary = await digest(db, actor, org, now, p, mode);
    if (summary?.digest) {
      const items = summary.digest.items;
      const overdue = items.filter((t) => t.due && Date.parse(t.due) < now.getTime()).length;
      n.subject =
        (mode === 'daily' ? 'Daily' : 'Weekly') +
        ' · ' +
        items.length +
        ' pending · ' +
        overdue +
        ' overdue · ' +
        eatDateString(now);
    }
    return summary;
  }
  const raw = n.entityType === 'mileage_claim' ? 'mileage' : n.entityType;
  const kind = kinds.find((k) => k === raw);
  const title = n.subject || 'Engineering update';
  const info: Mail = {
    org,
    category: 'Engineering',
    tag: 'UPDATE',
    heading: title,
    instruction: n.body || title,
    label: 'Open inbox',
    href: '/notifications',
  };
  if (!kind && raw !== 'project') return scheduled ? null : info;
  const task = kind && id ? await readTask(db, orgId, kind, id, await loadPolicy(db, orgId)) : null;
  let step: Step | null = task;
  if (scheduled) {
    if (raw === 'project' && p.projects) {
      step = null;
      for (const candidate of await projectSteps(db, orgId)) {
        if (candidate.id === id && (await fingerprint(candidate)) === n.body?.split('.')[0]) {
          step = candidate;
          break;
        }
      }
    }
    if (
      !step ||
      (step.kind !== 'project' && !step.covered) ||
      (await fingerprint(step)) !== n.body?.split('.')[0]
    )
      return null;
    const rule = reminder(p, step, now);
    if (mode === 'copy' && rule?.phase !== n.body?.split('.')[1]) return null;
    if (
      !rule ||
      (mode === 'escalation'
        ? !rule.escalate
        : (rule.external && !p.contractors) || (mode !== 'copy' && rule.phase !== mode))
    )
      return null;
    const authorized = await targets(db, orgId, step, mode, p);
    if (!authorized.some((a) => a.recipientId === to && a.recipientType === type)) return null;
  }
  if (raw === 'project')
    return actor
      ? projectMail(db, actor, n, org, p, step ?? undefined, mode === 'escalation')
      : null;
  if (!kind) return null;
  const portal = type === 'user' ? undefined : type;
  if (portal === 'contractor' && kind === 'pm_occurrence' && !scheduled) {
    // The advance maintenance notice is advisory. Only the internal planner can
    // allocate a visit. Contractors receive the order link after allocation.
    const [visit] = await rows<{ name: string; due_date: string }>(
      db,
      `SELECT s.name,o.due_date FROM pm_occurrences o JOIN pm_schedules s ON s.org_id=o.org_id AND s.id=o.pm_schedule_id
     WHERE o.org_id=? AND o.id=? AND s.assigned_contractor_id=? AND s.status='ACTIVE' AND o.status IN ('SCHEDULED','NOTIFIED_1M','NOTIFIED_2W')`,
      orgId,
      id,
      to,
    );
    if (!visit || !p.contractors) return null;
    return {
      ...info,
      category: 'Maintenance visit',
      instruction: 'Engineering will send a work order when this visit is allocated.',
      details: [
        ['Schedule', visit.name],
        ['Due date', visit.due_date],
      ],
      href: '/notifications',
    };
  }
  if (portal === 'contractor' && kind === 'mileage') {
    const [claim] = await rows<{ lpo_id: string }>(
      db,
      `SELECT m.lpo_id FROM mileage_claims m JOIN lpos l ON l.org_id=m.org_id AND l.id=m.lpo_id WHERE m.org_id=? AND m.id=? AND l.contractor_id=?`,
      orgId,
      id,
      to,
    );
    if (!claim) return null;
    return {
      ...info,
      category: 'Mileage claim',
      label: 'View mileage claim',
      href: '/contractor/lpos/' + encodeURIComponent(claim.lpo_id) + '#clpo-claim',
    };
  }
  if (portal && key) {
    // Portal recipients must still have a live, linked account and the
    // relevant grant. Never turn an internal allocation into a vendor task.
    const permission = kind === 'rfq' ? 'quotes.view' : modules[kind][1];
    const linked = await db.execute({
      sql: `SELECT 1 FROM ${table} v JOIN users u ON u.id=v.portal_user_id AND u.org_id=v.org_id
      JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id AND (r.org_id IS NULL OR r.org_id=u.org_id)
      JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions g ON rp.permission_id=g.id
      WHERE v.id=? AND v.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL AND r.code=? AND g.key=?`,
      args: [to, orgId, portal.toUpperCase(), permission],
    });
    if (!linked.rows.length) return null;
  }
  if (portal === 'contractor' && ['bill', 'work_cost', 'lpo'].includes(kind)) {
    const source = kind === 'bill' ? 'bills' : kind === 'work_cost' ? 'work_costs' : 'lpos';
    const current = await db.execute({
      sql: `SELECT 1 FROM ${source} WHERE org_id=? AND id=? AND contractor_id=?`,
      args: [orgId, id, to],
    });
    if (!current.rows.length) return null;
  }
  const scope = actor ? actorDataScope(actor.roles) : portal;
  if (
    actor &&
    scope !== 'org' &&
    !['work_order', 'service_request', 'asset_transfer'].includes(kind)
  )
    return null;
  if (
    actor &&
    !actor.perms.includes(modules[kind][1]) &&
    !(kind === 'asset_transfer' && actor.perms.some((a) => a.startsWith('assets.transfer.')))
  )
    return null;
  const record = await contextFor(db, orgId, kind, id);
  if (kind === 'work_order' || kind === 'service_request') {
    if (
      !record ||
      (scope === 'station' && record.stationUser !== to) ||
      (scope === 'contractor' && record.vendor !== to) ||
      (scope === 'technician' && record.tech !== to)
    )
      return null;
    if (key === 'request.raised.unrouted' && record.engineer) return null;
    if (['request.raised', 'requests.routed'].includes(key) && record.engineer !== to) return null;
  }
  const path =
    kind === 'work_order'
      ? workOrderPath(id, portal)
      : portal === 'contractor' && ['rfq', 'lpo'].includes(kind)
        ? '/contractor' + modules[kind][2] + encodeURIComponent(id)
        : modules[kind][2] + encodeURIComponent(id);
  info.href = path;
  info.category = display[kind];
  info.label = 'View ' + display[kind];
  // Legacy free-form notices have no action template. They are historical
  // correspondence, like closure receipts, even when the record is now closed.
  const receipt =
    !key ||
    (key !== 'rfq.awarded' &&
      /\.(paid|recorded|closed|cancelled|rejected|approved|awarded|declined|contractor_rejected|awarded.owner)$/.test(
        key,
      ));
  if (!task || !task.covered) {
    if (scheduled || (!receipt && p.suppressClosed)) return null;
    if (record)
      info.details = [
        ['Reference', record.ref],
        ['Location', record.location],
        ['Status', label(record.status)],
      ];
    if (
      key === 'workorder.contractor_rejected' &&
      record?.requestId &&
      actor?.perms.includes('requests.view')
    ) {
      info.href = '/requests/' + encodeURIComponent(record.requestId) + '#replacement';
      info.label = 'Review replacement';
    }
    return info;
  }
  if (receipt) return info;
  // Queued invitations must still be unanswered, even after a quiet period.
  if (portal === 'contractor' && kind === 'rfq' && !scheduled) {
    const ok = await db.execute({
      sql: `SELECT 1 FROM rfq_invitations i WHERE i.org_id=? AND i.rfq_id=? AND i.contractor_id=?
      AND i.status IN ('INVITED','VIEWED') AND NOT EXISTS(SELECT 1 FROM quotes q WHERE q.org_id=i.org_id
      AND q.rfq_id=i.rfq_id AND q.contractor_id=i.contractor_id AND q.status IN ('SUBMITTED','SELECTED'))`,
      args: [orgId, id, to],
    });
    if (!ok.rows.length) return null;
  }
  const external = !!portal;
  const oversight = mode === 'escalation' || mode === 'copy' || key === 'workflow.escalation';
  const canAct =
    !oversight &&
    (scheduled ||
      (await recipients(db, orgId, task, false)).some(
        (a) => a.recipientId === to && a.recipientType === type,
      ));
  if (p.suppressClosed && !scheduled) {
    const expected: Record<string, string> = {
      'rfq.awarded': 'CONTRACTOR_NOTIFIED',
      'workorder.assigned': 'CONTRACTOR_NOTIFIED',
      'pm.allocated': 'CONTRACTOR_NOTIFIED',
      'workorder.assignment_reminder': 'CONTRACTOR_ACCEPTED',
      'workorder.technician_assigned': 'TECH_ASSIGNED',
      'workorder.closure_requested': 'WORK_DONE_PENDING_CONFIRM',
      'request.raised': 'OPEN',
      'request.raised.unrouted': 'OPEN',
      'cost.pending.l1': 'PENDING_L1',
      'cost.pending.l2': 'PENDING_L2',
      'bill.pending.l1': 'PENDING_L1_ENG',
      'bill.pending.l2': 'PENDING_L2_ENG_MGR',
      'bill.pending.l3': 'PENDING_L3_FC',
    };
    if (key === 'workorder.arrival_confirmed' && task.code !== 'TECH_ONSITE') return null;
    if (key === 'workorder.reopened' && task.code !== 'IN_PROGRESS') return null;
    if (expected[key] && task.code !== expected[key]) return null;
    if (key === 'workorder.arrival_requested' && task.permission !== 'arrival.confirm') return null;
    if (
      (/^(cost|bill)\.pending\./.test(key) ||
        key === 'workorder.arrival_requested' ||
        key === 'workorder.closure_requested') &&
      !canAct
    )
      return null;
  }
  const assign =
    kind === 'service_request' &&
    !record?.engineer &&
    !!actor?.perms.includes('engineer_assignments.manage') &&
    task.code === 'OPEN' &&
    !oversight;
  const pendingQuote =
    kind === 'rfq' && portal === 'contractor' && ['rfq.invited', 'rfq.reminder'].includes(key);
  const owner = external && kind === 'rfq' ? 'Your organisation' : task.owner;
  const action = assign
    ? 'Assign an engineer'
    : external && kind === 'rfq'
      ? 'Submit your quotation'
      : task.action.replace(/\.$/, '');
  const actionable = canAct || assign || pendingQuote;
  const href = assign
    ? path + '#engineering-queue'
    : actionable
      ? actionPath(task, portal, record?.requestId ?? '')
      : path;
  if (assign && !scheduled)
    n.subject = [task.ref, label(task.priority) + ' priority', 'Assign an engineer'].join(' · ');
  const details: [string, string][] = [['Reference', task.ref]];
  if (record)
    details.push(
      ['Priority', label(record.priority ?? '')],
      ['Location', record.location],
      ['Equipment', [record.tag, record.asset].filter(Boolean).join(' · ')],
      ['Issue', record.issue?.slice(0, 450) ?? ''],
    );
  details.push(['Status', task.status], ['Waiting on', owner], ['Deadline', dueLabel(task.due)]);
  const reminderLabel =
    mode === 'escalation'
      ? 'ESCALATION'
      : mode === 'before'
        ? 'DUE SOON'
        : mode === 'overdue'
          ? 'OVERDUE'
          : mode === 'copy'
            ? 'FOR FOLLOW-UP'
            : 'REMINDER';
  const mail: Mail = {
    org,
    category: display[kind],
    heading: assign ? 'Assign an engineer' : task.ref + ' · ' + (record?.location || task.status),
    tag: scheduled ? reminderLabel : actionable ? 'ACTION REQUIRED' : 'UPDATE',
    details,
    instruction: oversight
      ? `Follow up with ${owner}. Next step: ${action}.`
      : actionable
        ? action + '.'
        : n.body || task.status,
    label:
      actionable && action.length <= 32
        ? action
        : actionable
          ? 'Review ' + display[kind]
          : 'View ' + display[kind],
    href,
  };
  if (actionable && kind === 'service_request' && task.code === 'ACCEPTED')
    mail.label = 'Plan the work';
  if (assign) {
    mail.instruction = 'Choose who will handle this request at ' + record?.location + '.';
    mail.label = 'Assign engineer';
  }
  if (actionable && kind === 'work_order' && task.code === 'CONTRACTOR_ACCEPTED') {
    mail.heading = 'Assign a technician';
    mail.label = 'Assign technician';
    mail.instruction = 'Choose a technician for this work order.';
  }
  return mail;
}
