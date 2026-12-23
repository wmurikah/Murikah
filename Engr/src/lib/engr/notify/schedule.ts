import type { Client, InStatement } from '@libsql/client/web';
import { emailKey, emailSettings, seedEmailPolicy, type EmailPolicy } from './emailPolicy.ts';
import { eatDateString, eatMinutesOfDay } from '../time.ts';
import { kinds, loadTasks, loadPolicy, modules, type Task } from '../workflow/monitor.ts';
import { recipients } from '../workflow/alerts.ts';
import { sampleNumber } from '../projects/sample.ts';
import { rows } from '../projects/read.ts';
import type { Item } from './renderEmail.ts';
import type { RecipientType } from '../notify.ts';

export const started = (p: EmailPolicy, now: Date) =>
  p.enabled && now.getTime() >= Date.parse(p.firstRunEat + '+03:00');
export function summaries(p: EmailPolicy, now: Date) {
  if (!started(p, now)) return [];
  const date = eatDateString(now),
    minute = eatMinutesOfDay(now);
  const reached = (hhmm: string) => minute >= Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
  const first = date === p.firstRunEat.slice(0, 10);
  const weekly = p.weekly && new Date(date).getUTCDay() === p.weeklyDay && reached(p.weeklyTime);
  const daily = p.daily && (first || reached(p.dailyTime));
  const result: string[] = [];
  if (daily && !(weekly && (first || p.dailyTime === p.weeklyTime))) result.push('daily');
  if (weekly) result.push('weekly');
  return result;
}

export type ProjectStep = Item & {
  kind: 'project';
  id: string;
  person: string;
  since: string;
  code: string;
  priority: string;
  taskId: string;
  costId?: string;
  except?: string[];
};
export type Step = Task | ProjectStep;
export async function projectSteps(db: Client, org: string): Promise<ProjectStep[]> {
  if (
    !(await db.execute("SELECT 1 FROM sqlite_schema WHERE name='projects' AND type='table'")).rows
      .length
  )
    return [];
  // A contractor's linked work order already owns its own reminder. Include only
  // the internal action for unlinked or finished orders. Skip blocked milestones.
  const data = await rows<Record<string, string>>(
    db,
    `SELECT p.id,p.project_no,p.manager_id,pm.full_name manager,
    t.id taskId,t.title,t.state,t.end_day,t.owner_id,o.full_name engineer,t.worker_id,e.full_name worker,w.status wo,
    coalesce((SELECT max(v.created_at) FROM project_events v WHERE v.org_id=p.org_id AND v.task_id=t.id),p.updated_at) since
    FROM projects p JOIN project_tasks t ON t.org_id=p.org_id AND t.project_id=p.id
    JOIN users pm ON pm.org_id=p.org_id AND pm.id=p.manager_id
    JOIN users o ON o.org_id=p.org_id AND o.id=t.owner_id
    LEFT JOIN users e ON e.org_id=p.org_id AND e.id=t.worker_id
    LEFT JOIN work_orders w ON w.org_id=p.org_id AND w.id=t.order_id AND w.deleted_at IS NULL
    WHERE p.org_id=? AND p.state='Active' AND p.project_no<>? AND t.state NOT IN ('Cancelled','Complete')
    AND (w.status IS NULL OR w.status IN ('CLOSED','CANCELLED','CONTRACTOR_REJECTED'))
    AND NOT EXISTS(SELECT 1 FROM project_dependencies d JOIN project_tasks b ON b.id=d.predecessor_id
      AND b.org_id=d.org_id WHERE d.org_id=p.org_id AND d.task_id=t.id AND b.state<>'Complete')`,
    org,
    sampleNumber,
  );
  const steps = data.map<ProjectStep>((r) => {
    const [person, owner, action] =
      r.state === 'PM review'
        ? [r.manager_id, r.manager, 'Accept milestone']
        : r.state === 'Engineer review' || r.wo === 'CLOSED'
          ? [r.owner_id, r.engineer, 'Review work']
          : r.worker_id
            ? [r.worker_id, r.worker, 'Update work']
            : [r.owner_id, r.engineer, 'Link order'];
    return {
      kind: 'project',
      id: r.id,
      taskId: r.taskId,
      person,
      owner,
      action,
      priority: '',
      status: r.state,
      code: r.state,
      since: r.since,
      ref: r.project_no + ' · ' + r.title,
      href: '/projects/' + r.id + '?tab=tasks#t-' + r.taskId,
      due: r.end_day + 'T23:59:59+03:00',
    };
  });
  const extra = await rows<Record<string, string>>(
    db,
    `SELECT p.id,p.project_no,p.name,p.state,p.manager_id,p.end_day,p.updated_at,
    p.site_by,p.submitted_by,s.station_manager_id,sm.full_name site,pm.full_name manager,
    c.id cost,c.maker_id,c.reference FROM projects p JOIN stations s ON s.org_id=p.org_id AND s.id=p.station_id
    JOIN users pm ON pm.org_id=p.org_id AND pm.id=p.manager_id
    LEFT JOIN users sm ON sm.org_id=s.org_id AND sm.id=s.station_manager_id
    LEFT JOIN project_internal_costs c ON c.org_id=p.org_id AND c.project_id=p.id AND c.state='Pending' AND p.state='Active'
    WHERE p.org_id=? AND p.project_no<>? AND (p.state IN ('Site review','Handover') OR
      (p.state='Active' AND (c.id IS NOT NULL OR
       (EXISTS(SELECT 1 FROM project_tasks t WHERE t.org_id=p.org_id AND t.project_id=p.id AND t.state='Complete')
       AND NOT EXISTS(SELECT 1 FROM project_tasks t WHERE t.org_id=p.org_id AND t.project_id=p.id AND t.state NOT IN ('Complete','Cancelled'))))))`,
    org,
    sampleNumber,
  );
  for (const r of extra) {
    const review = r.state === 'Site review';
    const closure = r.state === 'Handover';
    steps.push({
      kind: 'project',
      id: r.id,
      taskId: '',
      costId: r.cost,
      priority: '',
      since: r.updated_at,
      person: r.cost || closure ? '' : review ? r.station_manager_id : r.manager_id,
      except: r.cost ? [r.maker_id] : closure ? [r.site_by, r.submitted_by] : [],
      owner:
        r.cost || closure
          ? 'Independent engineering manager'
          : review
            ? r.site || 'Location manager'
            : r.manager,
      status: r.cost ? 'Pending' : r.state,
      code: r.state,
      ref: r.project_no + ' · ' + (r.reference || r.name),
      due: r.end_day + 'T23:59:59+03:00',
      action: r.cost
        ? 'Review cost'
        : review
          ? 'Review site'
          : closure
            ? 'Review closure'
            : 'Prepare handover',
      href: '/projects/' + r.id + (r.cost ? '?tab=costs#cost-' + r.cost : '?tab=handover'),
    });
  }
  return steps;
}

const hour = 3600000;
export function reminder(p: EmailPolicy, t: Step, now: Date) {
  if (!started(p, now) || !p.reminders) return null;
  const external = t.kind !== 'project' && !!(t.vendor || t.tech || t.awaitingQuotes);
  const due = t.due ? Date.parse(t.due) : Date.parse(t.since) + p.noTargetHours * hour;
  if (!Number.isFinite(due)) return null;
  const elapsed = (now.getTime() - due) / hour;
  if (elapsed < 0 && (!t.due || !p.beforeHours || elapsed < -p.beforeHours)) return null;
  const period = external ? p.contractorHours : p.repeatHours;
  const threshold = t.priority === 'CRITICAL' ? p.criticalHours : p.escalateHours;
  const phase = elapsed < 0 ? 'before' : t.due ? 'overdue' : 'pending';
  return {
    phase,
    external,
    escalate: elapsed >= threshold,
    slot: Math.max(0, Math.floor(elapsed / period)),
    period,
  };
}

type Target = { recipientType: RecipientType; recipientId: string };
export const user = (recipientId: string): Target => ({ recipientId, recipientType: 'user' });
export async function managers(db: Client, org: string, finance = false) {
  const data = await rows<{ id: string }>(
    db,
    `SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON u.id=ur.user_id
    JOIN roles r ON r.id=ur.role_id AND (r.org_id IS NULL OR r.org_id=u.org_id)
    WHERE u.org_id=? AND u.deleted_at IS NULL AND u.status='ACTIVE' AND r.code=? AND trim(coalesce(u.email,''))<>''`,
    org,
    finance ? 'FINANCIAL_CONTROLLER' : 'ENGINEERING_MANAGER',
  );
  return data.map((r) => user(r.id));
}

export async function targets(db: Client, org: string, t: Step, mode: string, p: EmailPolicy) {
  if (mode === 'escalation') return managers(db, org, t.kind !== 'project' && t.financeStage);
  if (t.kind === 'project')
    return t.person
      ? [user(t.person)]
      : (await managers(db, org)).filter((m) => !t.except?.includes(m.recipientId));
  if (mode === 'copy' && !p.ccContractor) return [];
  if (mode === 'copy') return (await copyUsers(db, org, t, p)).map((r) => user(r.id));
  return recipients(db, org, t, false);
}
export async function copyUsers(db: Client, org: string, t: Task, p: EmailPolicy) {
  if (!['service_request', 'work_order'].includes(t.kind)) return [];
  return rows<{ id: string; email: string }>(
    db,
    `SELECT DISTINCT u.id,u.email FROM users u JOIN user_roles ur ON ur.user_id=u.id
    JOIN roles r ON r.id=ur.role_id AND (r.org_id IS NULL OR r.org_id=u.org_id)
    WHERE u.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL AND trim(coalesce(u.email,''))<>''
    AND r.code IN ('ENGINEER','ENGINEERING_MANAGER')
    AND lower(trim(u.email)) LIKE '%@hasspetroleum.com'
    AND NOT EXISTS (SELECT 1 FROM contractors c WHERE c.org_id=u.org_id AND (c.portal_user_id=u.id OR lower(trim(c.email))=lower(trim(u.email))))
    AND NOT EXISTS (SELECT 1 FROM technicians x WHERE x.org_id=u.org_id AND (x.portal_user_id=u.id OR lower(trim(x.email))=lower(trim(u.email))))
    AND NOT EXISTS (SELECT 1 FROM user_roles u2 JOIN roles r2 ON r2.id=u2.role_id WHERE u2.user_id=u.id AND r2.code IN ('CONTRACTOR','TECHNICIAN'))
    AND (u.id IN (SELECT value FROM json_each(?)) OR (? AND u.id IN (
      SELECT s.assigned_engineer_id FROM work_orders w JOIN service_requests s ON s.id=w.request_id AND s.org_id=w.org_id
      WHERE w.id=? AND w.org_id=u.org_id AND s.deleted_at IS NULL)))
    AND EXISTS(SELECT 1 FROM user_roles a JOIN roles b ON b.id=a.role_id AND (b.org_id IS NULL OR b.org_id=u.org_id)
      JOIN role_permissions rp ON rp.role_id=b.id JOIN permissions perm ON perm.id=rp.permission_id
      WHERE a.user_id=u.id AND perm.key=?)`,
    org,
    JSON.stringify(p.ccUserIds),
    Number(p.ccAssignedEngineer && t.kind === 'work_order'),
    t.id,
    modules[t.kind][1],
  );
}

async function token(value: unknown) {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(hash, 0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fingerprint(t: Step) {
  return token([
    t.kind,
    t.id,
    t.code,
    t.since,
    t.due,
    t.person,
    t.kind === 'project'
      ? [t.taskId, t.costId, t.action]
      : [t.permission, t.vendor, t.tech, t.status],
  ]);
}

async function scheduleOrg(db: Client, org: string, now: Date) {
  const { policy: p, channel } = await emailSettings(db, org);
  if (!channel || !started(p, now)) return 0;
  const batch: InStatement[] = [];
  const day = eatDateString(now);
  const queue = async (
    target: Target,
    key: string,
    subject: string,
    kind: string,
    id: string,
    stamp: string,
  ) => {
    const { recipientType: type, recipientId: to } = target;
    const uid = await token([org, type, to, key, kind, id, stamp]);
    batch.push({
      sql: `INSERT INTO notifications(id,org_id,channel,recipient_${type}_id,template_key,subject,body,entity_type,entity_id,created_at)
       VALUES(?,?,'EMAIL',?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      args: [uid, org, to, 'scheduled.' + key, subject, stamp, kind, id, now.toISOString()],
    });
  };
  const digest = summaries(p, now);
  if (digest.length) {
    const people = await managers(db, org);
    for (const key of digest)
      for (const person of people)
        await queue(
          person,
          key,
          (key === 'weekly' ? 'Weekly' : 'Daily') + ' engineering summary · ' + day,
          'organisation',
          org,
          day,
        );
  }
  // Persist the summary independently, so an interrupted scan cannot lose it.
  let inserted = 0;
  if (batch.length) {
    inserted = (await db.batch(batch, 'write')).reduce((sum, r) => sum + r.rowsAffected, 0);
    batch.length = 0;
  }
  if (p.reminders) {
    const tasks: Step[] = await loadTasks(db, org, kinds, await loadPolicy(db, org));
    if (p.projects) tasks.push(...(await projectSteps(db, org)));
    // Skip already queued stages before doing per-recipient authorisation queries.
    const history = await rows<{
      body: string;
      template_key: string;
      created_at: string;
      sent_at: string;
      status: string;
    }>(
      db,
      `SELECT n.body,n.template_key,n.created_at,coalesce(
         (SELECT max(a.created_at) FROM audit_logs a WHERE a.org_id=n.org_id AND a.entity_type='notification'
          AND a.entity_id=n.id AND a.action='notification.sent' AND a.created_at>=n.sent_at
          AND NOT EXISTS (SELECT 1 FROM email_delivery ed WHERE ed.notification_id=n.id)), n.sent_at) AS sent_at,n.status
       FROM notifications n WHERE n.org_id=? AND n.channel='EMAIL'
       AND template_key LIKE 'scheduled.%' AND body IS NOT NULL AND entity_id IN (SELECT value FROM json_each(?))
       AND (template_key='scheduled.escalation' OR status='QUEUED' OR coalesce(n.sent_at,n.created_at)>=?)`,
      org,
      JSON.stringify([...new Set(tasks.map((t) => t.id))]),
      new Date(
        now.getTime() - (Math.max(p.repeatHours, p.contractorHours, 24) + 1) * hour,
      ).toISOString(),
    );
    const last = new Map<string, number>();
    for (const h of history) {
      const [stage] = h.body.split('.');
      const k = stage + h.template_key;
      last.set(
        k,
        h.status === 'QUEUED'
          ? Infinity
          : Math.max(last.get(k) ?? 0, Date.parse(h.sent_at || h.created_at)),
      );
    }
    let stages = 0;
    tasks.sort((a, b) => Number(b.priority === 'CRITICAL') - Number(a.priority === 'CRITICAL'));
    for (const t of tasks) {
      const rule = reminder(p, t, now);
      if (!rule) continue;
      const fp = await fingerprint(t);
      const modes: string[] = [];
      if (!rule.external || p.contractors) modes.push(rule.phase);
      if (rule.escalate) modes.push('escalation');
      const notified = new Set<string>();
      // Never send an escalation to an owner who is already receiving the same
      // stage reminder, including when the escalation falls on a later scan.
      let owners: Target[] | undefined;
      const size = batch.length;
      for (const mode of modes) {
        const recent = last.get(fp + 'scheduled.' + mode);
        if (
          recent &&
          (mode === 'escalation' ||
            mode === 'before' ||
            now.getTime() - recent < rule.period * hour)
        )
          continue;
        const stamp = fp + '.' + (mode === 'escalation' ? 'once' : rule.phase + '.' + rule.slot);
        const list = await targets(db, org, t, mode, p);
        if (mode === rule.phase) owners = list;
        if (mode === 'escalation' && !rule.external) {
          owners ??= await targets(db, org, t, rule.phase, p);
          for (const owner of owners) notified.add(owner.recipientType + owner.recipientId);
        }
        for (const target of list) {
          const k = target.recipientType + target.recipientId;
          if (notified.has(k)) continue;
          notified.add(k);
          const title =
            mode === 'escalation'
              ? 'Escalation'
              : mode === 'before'
                ? 'Due soon'
                : mode === 'overdue'
                  ? 'Overdue'
                  : 'Pending';
          await queue(target, mode, title + ' · ' + t.ref, t.kind, t.id, stamp);
        }
      }
      if (batch.length > size && ++stages >= 6) break;
    }
  }
  if (!batch.length) return inserted;
  return inserted + (await db.batch(batch, 'write')).reduce((sum, r) => sum + r.rowsAffected, 0);
}

export async function scanEmailSchedule(db: Client, now = new Date()) {
  await db.execute(seedEmailPolicy);
  const orgs = await db.execute({
    sql: `SELECT s.org_id FROM org_settings s JOIN organisations o ON o.id=s.org_id
    WHERE s.key=? AND o.deleted_at IS NULL AND o.status='ACTIVE'`,
    args: [emailKey],
  });
  let count = 0;
  for (const row of orgs.rows) {
    try {
      count += await scheduleOrg(db, String(row.org_id), now);
    } catch (error) {
      console.error('[engr.email] Schedule failed', row.org_id, error);
    }
  }
  return count;
}
