import type { Client } from '@libsql/client/web';
import { contractorReady, pendingArrival } from '../repos/workOrderQueues.ts';
import { assignmentKey } from '../repos/adminSlas.ts';
import { scheduleProblem, visitProblem, pendingVisit } from './maintenanceGate.ts';
import { payableBill } from './sod.ts';
import { dueTime, label } from './presentation.ts';
import { nextStep, workStatus } from '../workOrderGuidance.ts';
import type { SqlExecutor } from '../notify.ts';

export const modules = {
  service_request: ['Requests', 'requests.view', '/requests/'],
  work_order: ['Work orders', 'workorder.view', '/workorders/'],
  pm_schedule: ['Schedule activation', 'pm.view', '/pm/schedules/'],
  pm_occurrence: ['Maintenance allocation', 'pm.view', '/pm/occurrences/'],
  rfq: ['RFQs', 'rfq.view', '/rfqs/'],
  lpo: ['LPOs', 'lpo.view', '/lpos/'],
  mileage: ['Mileage', 'cost.approve', '/mileage/approvals?focus='],
  work_cost: ['Costs', 'cost.view', '/costs/'],
  bill: ['Bills and payments', 'bill.view', '/bills/'],
  asset_transfer: ['Asset transfers', 'assets.transfer.approve', '/admin/assets/transfers/'],
} as const;
export type Kind = keyof typeof modules;
export const kinds = Object.keys(modules) as Kind[];
export const policyKey = 'workflow_alerts_v1';
export interface Policy {
  enabled: boolean;
  escalationHours: number;
  hours: Partial<Record<Kind, number>>;
}
export function parsePolicy(raw: unknown): Policy {
  const data: Policy = { enabled: false, escalationHours: 24, hours: {} };
  try {
    const value = JSON.parse(String(raw));
    if (
      !Number.isInteger(value.escalationHours) ||
      value.escalationHours < 1 ||
      value.escalationHours > 8760
    )
      return data;
    for (const key of kinds) {
      const hours = value.hours?.[key];
      if (Number.isInteger(hours) && hours > 0 && hours <= 8760) data.hours[key] = hours;
    }
    data.enabled = value.enabled === true;
    data.escalationHours = value.escalationHours;
  } catch {
    /* Disabled until a manager saves valid settings. */
  }
  return data;
}
export async function loadPolicy(db: SqlExecutor, orgId: string) {
  const r = await db.execute({
    sql: 'SELECT value_json FROM org_settings WHERE org_id=? AND key=?',
    args: [orgId, policyKey],
  });
  return parsePolicy(r.rows[0]?.value_json);
}
type Source = { alias: string; select: string; from: string; where: string };
const sources: Record<Kind, Source> = {
  service_request: {
    alias: 'sr',
    select: `sr.priority,sr.request_no ref,sr.updated_at since,sr.assigned_engineer_id person,u.full_name owner,sr.raised_by maker,
 (SELECT w.status FROM work_orders w WHERE w.org_id=sr.org_id AND w.request_id=sr.id AND w.deleted_at IS NULL AND w.status<>'CANCELLED' ORDER BY w.created_at DESC,w.rowid DESC LIMIT 1) latest,
 EXISTS(SELECT 1 FROM rfqs q WHERE q.org_id=sr.org_id AND q.request_id=sr.id AND q.status IN ('OPEN','SENT_TO_PROCUREMENT')) sourcing`,
    from: "service_requests sr LEFT JOIN users u ON u.id=sr.assigned_engineer_id AND u.org_id=sr.org_id AND u.deleted_at IS NULL AND u.status='ACTIVE'",
    where: "sr.deleted_at IS NULL AND sr.status IN ('OPEN','ACCEPTED')",
  },
  work_order: {
    alias: 'wo',
    select: `(SELECT priority FROM service_requests WHERE org_id=wo.org_id AND id=wo.request_id) priority,wo.wo_no ref,wo.updated_at since,CASE WHEN wo.status='CREATED' AND wo.source='REQUEST' THEN (${contractorReady}) END ready,wo.source,wo.created_by maker,wo.contractor_id vendor,wo.technician_id tech,
 c.name contractor,t.full_name technician,s.station_manager_id person,u.full_name owner,
 (${pendingArrival}) arrival,(SELECT max(sa.created_at) FROM site_arrivals sa WHERE sa.org_id=wo.org_id AND sa.work_order_id=wo.id AND sa.confirmation_status='PENDING') requested,
 wo.contractor_accepted_at accepted,wo.created_at started,sl.response_hours,sl.resolution_hours,
 (SELECT value_json FROM org_settings os WHERE os.org_id=wo.org_id AND os.key='${assignmentKey}'||wo.sla_id) assignment_hours`,
    from: `work_orders wo JOIN stations s ON s.id=wo.station_id AND s.org_id=wo.org_id
 LEFT JOIN users u ON u.id=s.station_manager_id AND u.org_id=wo.org_id AND u.deleted_at IS NULL AND u.status='ACTIVE'
 LEFT JOIN contractors c ON c.id=wo.contractor_id AND c.org_id=wo.org_id
 LEFT JOIN technicians t ON t.id=wo.technician_id AND t.org_id=wo.org_id
 LEFT JOIN slas sl ON sl.id=wo.sla_id AND sl.org_id=wo.org_id`,
    where:
      "wo.deleted_at IS NULL AND wo.status NOT IN ('CLOSED','CANCELLED','CONTRACTOR_REJECTED')",
  },
  pm_schedule: {
    alias: 's',
    select: `s.name ref,s.updated_at since,s.created_by maker,${scheduleProblem()} problem`,
    from: 'pm_schedules s',
    where: "s.status='PAUSED'",
  },
  pm_occurrence: {
    alias: 'o',
    select: `s.name ref,o.updated_at since,o.due_date due,s.status schedule_status,${visitProblem} problem`,
    from: 'pm_occurrences o JOIN pm_schedules s ON s.id=o.pm_schedule_id AND s.org_id=o.org_id',
    where: `s.status IN ('ACTIVE','PAUSED') AND ${pendingVisit}`,
  },
  rfq: {
    alias: 'rq',
    select: `rq.rfq_no ref,rq.updated_at since,rq.due_date due,rq.created_by maker,rq.submitted_by sender,rq.submitted_at submitted,rq.released_at released,
 EXISTS(SELECT 1 FROM quotes q WHERE q.org_id=rq.org_id AND q.rfq_id=rq.id AND q.status IN ('SUBMITTED','SELECTED')) quoted,
 (SELECT group_concat(c.name,', ') FROM rfq_invitations i JOIN contractors c ON c.org_id=i.org_id AND c.id=i.contractor_id
 WHERE i.org_id=rq.org_id AND i.rfq_id=rq.id AND i.status IN ('INVITED','VIEWED') AND NOT EXISTS
 (SELECT 1 FROM quotes q WHERE q.org_id=i.org_id AND q.rfq_id=i.rfq_id AND q.contractor_id=i.contractor_id AND q.status IN ('SUBMITTED','SELECTED'))) outstanding`,
    from: 'rfqs rq',
    where: "rq.status IN ('OPEN','SENT_TO_PROCUREMENT')",
  },
  lpo: {
    alias: 'l',
    select: `l.lpo_no ref,l.updated_at since,l.created_by maker,l.submitted_by sender,l.submitted_at submitted,l.approved_at approved,l.issued_at issued,l.contractor_id vendor,c.name contractor,
 EXISTS(SELECT 1 FROM work_orders w WHERE w.org_id=l.org_id AND w.lpo_id=l.id AND w.deleted_at IS NULL) attached,
 EXISTS(SELECT 1 FROM work_orders w WHERE w.org_id=l.org_id AND w.lpo_id=l.id AND w.deleted_at IS NULL AND w.status NOT IN ('CLOSED','CANCELLED')) unfinished`,
    from: 'lpos l JOIN contractors c ON c.org_id=l.org_id AND c.id=l.contractor_id',
    where: "l.status IN ('OPEN','IN_PROGRESS')",
  },
  mileage: {
    alias: 'm',
    select: 'l.lpo_no ref,m.created_at since',
    from: 'mileage_claims m JOIN lpos l ON l.org_id=m.org_id AND l.id=m.lpo_id',
    where: "m.status='SUBMITTED'",
  },
  work_cost: {
    alias: 'wc',
    select:
      'wo.wo_no ref,wc.updated_at since,wc.contractor_id vendor,c.name contractor,wc.subtotal_minor subtotal',
    from: 'work_costs wc JOIN work_orders wo ON wo.id=wc.work_order_id AND wo.org_id=wc.org_id JOIN contractors c ON c.id=wc.contractor_id AND c.org_id=wc.org_id',
    where: "wc.status NOT IN ('REJECTED','APPROVED')",
  },
  bill: {
    alias: 'b',
    select: `b.bill_no ref,b.updated_at since,b.contractor_id vendor,c.name contractor,
 EXISTS(SELECT 1 FROM bill_costs bc WHERE bc.org_id=b.org_id AND bc.bill_id=b.id) attached,b.invoice_required,i.id invoice,i.due_date due`,
    from: `bills b JOIN contractors c ON c.org_id=b.org_id AND c.id=b.contractor_id
 LEFT JOIN supplier_invoices i ON i.org_id=b.org_id AND i.bill_id=b.id`,
    where: `(b.status NOT IN ('PAID','REJECTED','APPROVED_READY_FOR_PAYMENT') OR (${payableBill}))`,
  },
  asset_transfer: {
    alias: 'tr',
    select: `a.tag ref,coalesce(tr.dispatched_at,tr.approved_at,tr.requested_at) since,tr.requested_by maker,tr.dispatched_by,
 CASE WHEN tr.status='APPROVED' THEN fs.station_manager_id ELSE ts.station_manager_id END person,
 CASE WHEN tr.status='APPROVED' THEN fs.name ELSE ts.name END station,
 (SELECT full_name FROM users WHERE org_id=tr.org_id AND status='ACTIVE' AND deleted_at IS NULL AND id=CASE WHEN tr.status='APPROVED' THEN fs.station_manager_id ELSE ts.station_manager_id END) owner`,
    from: `asset_transfers tr JOIN assets a ON a.id=tr.asset_id AND a.org_id=tr.org_id
 JOIN stations fs ON fs.id=tr.from_station_id AND fs.org_id=tr.org_id
 JOIN stations ts ON ts.id=tr.to_station_id AND ts.org_id=tr.org_id`,
    where: "tr.status IN ('REQUESTED','APPROVED','DISPATCHED')",
  },
};

function statement(orgId: string, kind: Kind, id?: string | string[]) {
  const { alias, select, from, where } = sources[kind];
  const restriction = Array.isArray(id)
    ? `AND ${alias}.id IN (SELECT value FROM json_each(?))`
    : id !== undefined
      ? `AND ${alias}.id=?`
      : '';
  return {
    sql: `SELECT ${alias}.id,${alias}.status,${select} FROM ${from} WHERE ${alias}.org_id=? AND ${where} ${restriction}`,
    args: id !== undefined ? [orgId, Array.isArray(id) ? JSON.stringify(id) : id] : [orgId],
  };
}
const manager = 'Engineering manager';
const finance = 'Financial controller';
type Row = Record<string, unknown>;
export function describe(kind: Kind, r: Row, policy: Policy) {
  const id = String(r.id),
    code = String(r.status);
  let since = String(r.since),
    status = label(code),
    owner = manager,
    action = '',
    permission = '',
    except = '',
    person = '',
    vendor = '',
    tech = '';
  let due: string | null = null;
  let hours = policy.hours[kind],
    anchor = since;
  let covered = true;
  let awaitingQuotes = false;
  const contractor = () => {
    vendor = String(r.vendor ?? '');
    owner = String(r.contractor ?? 'Contractor');
  };
  switch (kind) {
    case 'service_request':
      if (code === 'OPEN') {
        owner = manager;
        action = 'Review and accept or reject the request';
        permission = 'requests.accept';
        except = String(r.maker);
      } else if (r.sourcing || r.latest === 'CREATED') {
        owner = r.sourcing ? 'Procurement' : manager;
        action = r.sourcing ? 'Review the linked RFQ' : 'Review the proposed contractor';
        covered = false;
      } else {
        action =
          r.latest === 'CONTRACTOR_REJECTED'
            ? 'Reassign contractor'
            : 'Prepare a work order or request quotes';
        owner = String(r.owner ?? 'Engineering manager queue');
        person = String(r.person ?? '');
        permission = 'workorder.create';
      }
      break;
    case 'work_order': {
      const arrival = !!r.arrival;
      [owner, action] = nextStep({
        status: code,
        source: String(r.source),
        arrivalPending: arrival,
        technicianName: r.technician ? String(r.technician) : null,
        contractorName: r.contractor ? String(r.contractor) : null,
        assignmentDueAt: null,
      });
      status = workStatus(code);
      if (code === 'CREATED') {
        permission = 'workorder.assign';
        except = String(r.maker);
        if (r.source === 'LPO') covered = false;
        else {
          status = 'Awaiting manager approval';
          if (!r.ready) {
            status = 'Contractor setup required';
            owner = 'Contractor administrator';
            action = 'Check contractor eligibility and portal access';
            permission = 'contractors.manage';
            except = '';
          }
        }
      } else if (
        code === 'CONTRACTOR_NOTIFIED' ||
        code === 'CONTRACTOR_ACCEPTED' ||
        code === 'TECH_REJECTED'
      ) {
        contractor();
        if (code === 'CONTRACTOR_ACCEPTED' && Number(r.assignment_hours) > 0) {
          hours = Number(r.assignment_hours);
          anchor = String(r.accepted || since);
        }
        if (code === 'CONTRACTOR_NOTIFIED' && r.response_hours != null)
          hours = Number(r.response_hours);
      } else if (arrival || code === 'WORK_DONE_PENDING_CONFIRM') {
        person = String(r.person ?? '');
        owner = String(r.owner ?? 'Location manager');
        permission = arrival ? 'arrival.confirm' : 'jobcard.confirm';
        if (arrival) {
          since = String(r.requested || since);
          anchor = since;
          status = 'Awaiting arrival confirmation';
        }
      } else {
        tech = String(r.tech ?? '');
        if (r.resolution_hours != null) {
          hours = Number(r.resolution_hours);
          anchor = String(r.started);
        }
      }
      break;
    }
    case 'pm_schedule':
      except = String(r.maker ?? '');
      status = r.problem ? 'Setup required' : 'Awaiting independent activation';
      permission = r.problem ? 'pm.edit' : 'pm.activate';
      action = String(r.problem ?? 'Review and activate the schedule');
      if (r.problem) {
        owner = 'Maintenance planner';
        except = '';
      }
      break;
    case 'pm_occurrence':
      covered = r.schedule_status === 'ACTIVE';
      due = dueTime(String(r.due));
      permission = r.problem ? 'pm.edit' : 'pm.allocate';
      action = String(
        r.problem ??
          (code === 'MISSED'
            ? 'Review overdue visit and allocate work'
            : 'Allocate contractor and create work order'),
      );
      break;
    case 'rfq':
      if (code === 'SENT_TO_PROCUREMENT') {
        owner = 'Independent procurement approver';
        action = 'Review the recommended award';
        permission = 'rfq.award';
      } else if (!r.submitted && !r.released) {
        status = 'Draft';
        owner = 'RFQ creator';
        person = String(r.maker);
        permission = 'rfq.submit';
        action = 'Submit for release';
      } else if (!r.released) {
        status = 'Awaiting release';
        permission = 'rfq.release';
        except = String(r.sender);
        action = 'Release invitations';
      } else if (r.quoted) {
        status = 'Ready for evaluation';
        action = 'Compare submitted quotations';
        permission = 'rfq.award';
      } else {
        status = 'Awaiting quotations';
        awaitingQuotes = !!r.outstanding;
        owner = String(r.outstanding ?? manager);
        action = r.outstanding
          ? 'Submit quotations or follow up on invitations'
          : 'Review declined invitations';
        due = dueTime(String(r.due ?? ''));
        permission = 'rfq.release';
      }
      break;
    case 'lpo':
      if (!r.submitted) {
        status = 'Draft';
        owner = 'LPO creator';
        person = String(r.maker);
        action = r.attached ? 'Submit for approval' : 'Add a work order and submit';
        permission = 'lpo.submit';
      } else if (!r.approved) {
        status = 'Awaiting approval';
        action = 'Review and approve the LPO';
        permission = 'lpo.approve';
        except = String(r.sender ?? r.maker);
      } else if (!r.issued) {
        status = 'Approved';
        permission = 'lpo.issue';
        action = 'Issue the LPO';
      } else if (r.unfinished) {
        contractor();
        action = 'Complete linked work orders';
      } else {
        status = 'Ready to close';
        permission = 'lpo.close';
        action = 'Close the LPO';
      }
      break;
    case 'asset_transfer':
      if (code === 'REQUESTED') {
        action = 'Approve or reject the transfer';
        permission = 'assets.transfer.approve';
        except = String(r.maker);
      } else {
        const send = code === 'APPROVED';
        owner = String(r.owner ?? 'Location manager') + ' · ' + r.station;
        action = send ? 'Dispatch asset from source' : 'Confirm receipt at destination';
        permission = send ? 'assets.transfer.dispatch' : 'assets.transfer.receive';
        person = String(r.person ?? '');
        if (!send) except = String(r.dispatched_by);
      }
      break;
    case 'mileage':
      action = 'Review mileage claim';
      permission = 'cost.approve';
      break;
    case 'work_cost':
      if (code === 'SUBMITTED') {
        action = 'Check the approval stage before review';
        permission = 'cost.approve';
      } else if (code === 'DRAFT' || code === 'RECALLED') {
        contractor();
        action = Number(r.subtotal) > 0 ? 'Submit cost for approval' : 'Add a positive cost item';
      } else {
        action = 'Approve or reject cost';
        permission = 'cost.approve';
      }
      break;
    case 'bill':
      if (code === 'SUBMITTED') {
        action = 'Check the approval stage before review';
        permission = 'bill.approve.engineering';
      } else if (code === 'DRAFT') {
        contractor();
        action = !r.attached
          ? 'Attach approved costs'
          : r.invoice_required && !r.invoice
            ? 'Record the original invoice'
            : 'Submit bill for review';
      } else if (code === 'APPROVED_READY_FOR_PAYMENT') {
        action = 'Record outstanding payment';
        owner = finance;
        due = dueTime(String(r.due ?? ''));
        permission = 'payment.record';
      } else {
        action = 'Approve or reject bill';
        owner = code === 'PENDING_L3_FC' ? finance : manager;
        permission = owner === finance ? 'bill.approve.finance' : 'bill.approve.engineering';
      }
      break;
  }
  if (!due && hours != null && Number.isFinite(Date.parse(anchor) + hours * 3600000))
    due = new Date(Date.parse(anchor) + hours * 3600000).toISOString();
  const financeStage = permission === 'payment.record' || permission === 'bill.approve.finance';
  const escalation = financeStage ? 'Finance management' : manager;
  return {
    kind,
    id,
    priority: String(r.priority ?? ''),
    routed: kind==='service_request' && !!r.person,
    ref: String(r.ref),
    code,
    status,
    since,
    owner,
    action,
    permission,
    person,
    except,
    vendor,
    tech,
    due,
    escalation,
    covered,
    financeStage,
    awaitingQuotes,
    href: modules[kind][2] + encodeURIComponent(id),
  };
}
export type Task = ReturnType<typeof describe>;
export async function readTask(
  db: SqlExecutor,
  orgId: string,
  kind: Kind,
  id: string,
  policy: Policy,
) {
  const row = (await db.execute(statement(orgId, kind, id))).rows[0];
  return row ? describe(kind, row, policy) : null;
}
export async function loadTasks(db: Client, orgId: string, selected: Kind[], policy: Policy) {
  if (!selected.length) return [];
  const results = await db.batch(
    selected.map((k) => statement(orgId, k)),
    'read',
  );
  return results
    .flatMap((set, i) => set.rows.map((r) => describe(selected[i], r, policy)))
    .filter((t) => t.covered)
    .sort(
      (a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.since.localeCompare(b.since),
    );
}

/** Enrich an already authorised queue. Keep paused/linked detail steps and never scan
 * other records for a portal user. Only render the fields intended for this audience. */
export async function queueTasks(db: Client, orgId: string, records: { kind: Kind; id: string }[]) {
  const tasks = new Map<string, Task>();
  if (!records.length) return tasks;
  const selected = [...new Set(records.map((r) => r.kind))];
  const policy = await loadPolicy(db, orgId);
  const results = await db.batch(
    selected.map((kind) =>
      statement(
        orgId,
        kind,
        records.filter((r) => r.kind === kind).map((r) => r.id),
      ),
    ),
    'read',
  );
  results.forEach((result, i) => {
    for (const row of result.rows) {
      const task = describe(selected[i], row, policy);
      tasks.set(task.kind + ':' + task.id, task);
    }
  });
  return tasks;
}

export function invitationStep(dueDate: string | null) {
  return {
    status: 'Awaiting your quotation',
    owner: 'Your company',
    action: 'Submit your quotation or decline the invitation.',
    due: dueTime(dueDate),
    escalation: manager,
  };
}

export const costIntakeStep = {
  status: 'Work closed · cost outstanding',
  owner: 'Your company',
  action: 'Create a cost for the completed work',
  due: null,
  escalation: 'Engineering manager',
};
