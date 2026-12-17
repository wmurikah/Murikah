/**
 * Live sidebar counters. A count is a distinct record the signed-in actor can
 * move forward now, not a total of all open records or unread messages.
 * All statements are scoped to the active organisation, current permissions,
 * and (for portal roles) the user's linked station/contractor/technician.
 *
 * Keep these state predicates aligned with the existing workflow endpoints.
 * This is a read-only presentation layer; it never changes workflow state.
 */
import { queueTasks, invitationStep, costIntakeStep, type Kind } from '../workflow/monitor.ts';
import type { Client } from '@libsql/client/web';
import { allocatableSchedule, scheduleProblem, visitProblem, pendingVisit } from '../workflow/maintenanceGate.ts';
import { independentSql, payableBill, payerSql } from '../workflow/sod.ts';
import { workOrderPath } from '../workOrderPath.ts';
import { alwaysApproveRoles, senderSql } from './procurement.ts';
import { actorDataScope } from '../auth/dataScope.ts';
import {
  portalActions,
  pendingArrival,
  requestDraft,
  mayReviewAssignment,
  contractorReady,
} from './workOrderQueues.ts';

export type PendingNavKey =
  | 'requests'
  | 'workorders'
  | 'rfqs'
  | 'maintenance'
  | 'lpos'
  | 'stationConfirmations'
  | 'procurementApprovals'
  | 'mileageApprovals'
  | 'costApprovals'
  | 'billApprovals'
  | 'costs'
  | 'bills'
  | 'payments'
  | 'assetTransfers';

export type PendingNavCounts = Partial<Record<PendingNavKey, number>>;

export interface PendingNavActor {
  orgId: string;
  userId: string;
  roles: readonly string[];
  perms: readonly string[];
}

type QueueKind = Kind | 'invitation' | 'cost_intake';

export interface CountStatement {
  kind: QueueKind;
  key: PendingNavKey;
  sql: string;
  recordsSql: string;
  action: string;
  path: (id: string) => string;
  args: Array<string | number>;
}

export function requestActions(userId: string, perms: readonly string[]) {
  const has = (permission: string) => perms.includes(permission);
  const conditions: string[] = [];
  const args: Array<string | number> = [];
  if (has('requests.accept') || has('requests.reject')) {
    conditions.push("(sr.status = 'OPEN' AND sr.raised_by <> ?)");
    args.push(userId);
  }
  if (has('workorder.create') || has('rfq.create')) {
    conditions.push(
      "(sr.status = 'ACCEPTED' AND (sr.assigned_engineer_id = ? OR sr.assigned_engineer_id IS NULL) AND NOT EXISTS (SELECT 1 FROM work_orders wo WHERE wo.org_id = sr.org_id AND wo.request_id = sr.id AND wo.deleted_at IS NULL AND wo.status NOT IN ('CONTRACTOR_REJECTED','CANCELLED')) AND NOT EXISTS (SELECT 1 FROM rfqs rq WHERE rq.org_id = sr.org_id AND rq.request_id = sr.id AND rq.status IN ('OPEN','SENT_TO_PROCUREMENT')))",
    );
    args.push(userId);
  }
  return { sql: conditions.join(' OR ') || '0', args };
}

/** Build the authorised queries before contacting Turso; no client-supplied filters. */
export function pendingNavigationPlan(actor: PendingNavActor, today: string): CountStatement[] {
  const { orgId, userId } = actor;
  const has = (permission: string) => actor.perms.includes(permission);
  const scope = actorDataScope(actor.roles);
  const statements: CountStatement[] = [];
  // Counts and links share the complete FROM/WHERE clause and bound parameters.
  const add = (
    key: PendingNavKey,
    kind: QueueKind,
    action: string,
    fields: string,
    path: CountStatement['path'],
    from: string,
    args: Array<string | number> = [orgId],
  ) =>
    statements.push({
      key,
      kind,
      action,
      path,
      args,
      sql: `SELECT COUNT(*) AS n ${from}`,
      recordsSql: `SELECT ${fields} AS label ${from} ORDER BY label, 1`,
    });
  const costLabel =
    '(SELECT wo.wo_no FROM work_orders wo WHERE wo.org_id = wc.org_id AND wo.id = wc.work_order_id)';

  if (scope === 'org' && has('requests.view')) {
    const { sql, args } = requestActions(userId, actor.perms);
    if (sql !== '0')
      add(
        'requests',
        'service_request',
        'Review request',
        `sr.id, sr.request_no`,
        (id) => '/requests/' + id,
        `FROM service_requests sr WHERE sr.org_id = ? AND sr.deleted_at IS NULL AND (${sql})`,
        [orgId, ...args],
      );
  }

  if (has('workorder.view')) {
    if (scope === 'contractor' || scope === 'technician') {
      const queue = portalActions(scope, actor.perms);
      if (queue.sql !== '0') {
        const owner =
          scope === 'contractor'
            ? 'JOIN contractors c ON c.id = wo.contractor_id AND c.org_id = wo.org_id'
            : 'JOIN technicians t ON t.id = wo.technician_id AND t.org_id = wo.org_id';
        const alias = scope === 'contractor' ? 'c' : 't';
        add(
          'workorders',
          'work_order',
          'Review work order',
          `wo.id, wo.status, wo.wo_no`,
          (id) => workOrderPath(id, scope),
          `FROM work_orders wo ${owner}
          WHERE wo.org_id = ? AND wo.deleted_at IS NULL AND ${alias}.portal_user_id = ? AND (${queue.sql})`,
          [orgId, userId],
        );
      }
    } else if (mayReviewAssignment(actor))
      add(
        'workorders',
        'work_order',
        'Review assignment',
        `wo.request_id, wo.id AS task_id, wo.wo_no`,
        (id) => '/requests/' + id + '#review-assignment',
        `FROM work_orders wo WHERE wo.org_id = ? AND wo.deleted_at IS NULL
        AND ${requestDraft} AND wo.created_by <> ? AND ${contractorReady}`,
        [orgId, userId],
      );
  }

  if (scope === 'contractor' && has('quotes.view') && has('quotes.submit'))
    add(
      'rfqs',
      'invitation',
      'Respond to RFQ',
      `rq.id, rq.due_date, rq.rfq_no`,
      (id) => '/contractor/rfqs/' + id,
      "FROM rfq_invitations i JOIN contractors c ON c.id = i.contractor_id AND c.org_id = i.org_id JOIN rfqs rq ON rq.id = i.rfq_id AND rq.org_id = i.org_id WHERE i.org_id = ? AND c.portal_user_id = ? AND i.status <> 'DECLINED' AND rq.status = 'OPEN' AND rq.released_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.rfq_id = rq.id AND q.contractor_id = c.id AND q.org_id = i.org_id AND q.status IN ('SUBMITTED','SELECTED'))",
      [orgId, userId],
    );
  else if (scope === 'org' && has('rfq.view')) {
    const conditions: string[] = [];
    const args: Array<string | number> = [orgId];
    if (has('rfq.submit')) {
      conditions.push("(rq.status = 'OPEN' AND rq.submitted_at IS NULL AND rq.created_by = ?)");
      args.push(userId);
    }
    if (has('rfq.release')) {
      conditions.push(
        "(rq.status = 'OPEN' AND rq.submitted_at IS NOT NULL AND rq.released_at IS NULL AND rq.submitted_by <> ?)",
      );
      args.push(userId);
    }
    if (has('rfq.award') || has('quotes.select'))
      conditions.push(
        "(rq.status = 'OPEN' AND rq.released_at IS NOT NULL AND EXISTS (SELECT 1 FROM quotes q WHERE q.rfq_id = rq.id AND q.org_id = rq.org_id AND q.status IN ('SUBMITTED','SELECTED')))",
      );
    if (conditions.length)
      add(
        'rfqs',
        'rfq',
        'Review RFQ',
        `rq.id, rq.rfq_no`,
        (id) => '/rfqs/' + id,
        'FROM rfqs rq WHERE rq.org_id = ? AND (' + conditions.join(' OR ') + ')',
        args,
      );
  }

  if (scope === 'org' && has('pm.view')) {
    const conditions: string[] = [];
    const args: Array<string | number> = [orgId];
    if (has('pm.activate')) {
      conditions.push(`(p.status='PAUSED' AND p.created_by IS NOT ? AND (${scheduleProblem('p')}) IS NULL)`);
      args.push(userId);
    }
    if(has('pm.edit')) conditions.push(`(p.status='PAUSED' AND (${scheduleProblem('p')}) IS NOT NULL)`);
    if (conditions.length)
      add(
        'maintenance',
        'pm_schedule',
        'Review maintenance schedule',
        `p.id, p.name`,
        (id) => '/pm/schedules/' + id,
        'FROM pm_schedules p WHERE p.org_id = ? AND (' + conditions.join(' OR ') + ')',
        args,
      );
    if (has('pm.edit'))
      add(
        'maintenance',
        'pm_occurrence',
        'Correct maintenance setup',
        `o.id, s.name || ' · ' || o.due_date`,
        (id) => '/pm/occurrences/' + id,
        `FROM pm_occurrences o JOIN pm_schedules s ON s.id=o.pm_schedule_id AND s.org_id=o.org_id
         WHERE o.org_id=? AND s.status='ACTIVE' AND ${pendingVisit} AND (${visitProblem}) IS NOT NULL`,
      );
    if (has('pm.allocate'))
      add(
        'maintenance',
        'pm_occurrence',
        'Allocate maintenance',
        `o.id, (SELECT p.name FROM pm_schedules p WHERE p.org_id = o.org_id AND p.id = o.pm_schedule_id) || ' · ' || o.due_date`,
        (id) => '/pm/occurrences/' + id,
        "FROM pm_occurrences o JOIN pm_schedules s ON s.id=o.pm_schedule_id AND s.org_id=o.org_id WHERE o.org_id = ? AND o.due_date <= ? AND "+allocatableSchedule,
        [orgId, today],
      );
  }

  if (scope === 'org' && has('lpo.view')) {
    const conditions: string[] = [];
    const args: Array<string | number> = [orgId];
    if (has('lpo.submit')) {
      conditions.push(
        "(l.status = 'OPEN' AND l.submitted_at IS NULL AND l.created_by = ? AND EXISTS (SELECT 1 FROM work_orders wo WHERE wo.lpo_id = l.id AND wo.org_id = l.org_id AND wo.deleted_at IS NULL))",
      );
      args.push(userId);
    }
    if (has('lpo.approve')) {
      conditions.push(
        "(l.status = 'OPEN' AND l.submitted_at IS NOT NULL AND l.approved_at IS NULL AND COALESCE(l.submitted_by,l.created_by) <> ?)",
      );
      args.push(userId);
    }
    if (has('lpo.issue'))
      conditions.push("(l.status = 'OPEN' AND l.approved_at IS NOT NULL AND l.issued_at IS NULL)");
    if (has('lpo.close')) conditions.push(`(l.status='IN_PROGRESS' AND NOT EXISTS(SELECT 1 FROM work_orders w WHERE w.org_id=l.org_id AND w.lpo_id=l.id AND w.deleted_at IS NULL AND w.status NOT IN ('CLOSED','CANCELLED')))`);
    if (conditions.length)
      add(
        'lpos',
        'lpo',
        'Review LPO',
        `l.id, l.lpo_no`,
        (id) => '/lpos/' + id,
        'FROM lpos l WHERE l.org_id = ? AND (' + conditions.join(' OR ') + ')',
        args,
      );
  }

  if (
    scope === 'station' &&
    has('workorder.view') &&
    (has('arrival.confirm') || has('jobcard.confirm'))
  )
    add(
      'stationConfirmations',
      'work_order',
      'Confirm site work',
      `wo.id, wo.status, wo.wo_no`,
      (id) => workOrderPath(id, scope),
      `FROM work_orders wo JOIN stations s ON s.id = wo.station_id AND s.org_id = wo.org_id WHERE wo.org_id = ? AND wo.deleted_at IS NULL AND s.station_manager_id = ? AND ((${pendingArrival} AND ? = 1) OR (wo.status = 'WORK_DONE_PENDING_CONFIRM' AND ? = 1))`,
      [orgId, userId, Number(has('arrival.confirm')), Number(has('jobcard.confirm'))],
    );

  if (scope === 'org' && has('rfq.award'))
    add(
      'procurementApprovals',
      'rfq',
      'Review procurement award',
      `rq.id, rq.rfq_no`,
      (id) => '/procurement/approvals?focus=' + id,
      `FROM rfqs rq WHERE rq.org_id = ? AND rq.status = 'SENT_TO_PROCUREMENT'
        AND (? = 1 OR (rq.created_by <> ? AND ${senderSql} IS NOT ?))`,
      [
        orgId,
        Number(actor.roles.some((role) => alwaysApproveRoles.includes(role))),
        userId,
        userId,
      ],
    );

  if (scope === 'org' && has('cost.approve')) {
    add(
      'mileageApprovals',
      'mileage',
      'Review mileage',
      `id, (SELECT l.lpo_no FROM lpos l WHERE l.org_id = mileage_claims.org_id AND l.id = mileage_claims.lpo_id)`,
      (id) => '/mileage/approvals?focus=' + id,
      "FROM mileage_claims WHERE org_id = ? AND status = 'SUBMITTED'",
    );
    add(
      'costApprovals',
      'work_cost',
      'Review cost',
      `wc.id, ${costLabel}`,
      (id) => (has('cost.view') ? '/costs/' + id : '/costs/approvals?focus=' + id),
      `FROM work_costs wc WHERE wc.org_id = ? AND wc.status IN ('PENDING_L1','PENDING_L2') AND ${independentSql('cost')}`,
      [orgId,userId,userId],
    );
  }

  if (scope === 'org' && (has('bill.approve.engineering') || has('bill.approve.finance'))) {
    const statuses: string[] = [];
    if (has('bill.approve.engineering')) statuses.push("'PENDING_L1_ENG'", "'PENDING_L2_ENG_MGR'");
    if (has('bill.approve.finance')) statuses.push("'PENDING_L3_FC'");
    add(
      'billApprovals',
      'bill',
      'Review bill',
      `id, bill_no`,
      (id) => (has('bill.view') ? '/bills/' + id : '/bills/approvals?focus=' + id),
      `FROM bills b WHERE b.org_id=? AND b.status IN (${statuses.join(',')}) AND ${independentSql('bill')}`,
      [orgId,userId,userId],
    );
  }

  if (scope === 'contractor') {
    if (has('cost.view') && has('cost.submit'))
      add(
        'costs',
        'work_cost',
        'Prepare or submit cost',
        `wc.id, ${costLabel}`,
        (id) => '/costs/' + id,
        "FROM work_costs wc JOIN contractors c ON c.id = wc.contractor_id AND c.org_id = wc.org_id WHERE wc.org_id = ? AND c.portal_user_id = ? AND wc.status IN ('DRAFT','RECALLED')",
        [orgId, userId],
      );
    if (has('cost.view') && has('cost.create'))
      add(
        'costs',
        'cost_intake',
        'Raise cost',
        `wo.id, wo.wo_no`,
        (id) => '/contractor/costs?workorder=' + id,
        "FROM work_orders wo JOIN contractors c ON c.id = wo.contractor_id AND c.org_id = wo.org_id WHERE wo.org_id = ? AND wo.deleted_at IS NULL AND wo.status = 'CLOSED' AND c.portal_user_id = ? AND NOT EXISTS (SELECT 1 FROM work_costs wc WHERE wc.work_order_id = wo.id AND wc.org_id = wo.org_id AND wc.status <> 'REJECTED')",
        [orgId, userId],
      );
    if (has('bill.view') && has('bill.submit'))
      add(
        'bills',
        'bill',
        'Prepare or submit bill',
        `b.id, b.bill_no`,
        (id) => '/bills/' + id,
        "FROM bills b JOIN contractors c ON c.id = b.contractor_id AND c.org_id = b.org_id WHERE b.org_id = ? AND c.portal_user_id = ? AND b.status = 'DRAFT'",
        [orgId, userId],
      );
  }

  if (scope === 'org' && has('payment.record'))
    add(
      'payments',
      'bill',
      'Record payment',
      `b.id, b.bill_no`,
      (id) => '/payments?focus=' + id,
      `FROM bills b WHERE b.org_id=? AND ${payableBill} AND ${payerSql}`,
      [orgId, userId],
    );

  // Transfer counts represent the next action, not an unread notification.
  if (
    has('assets.transfer.request') ||
    has('assets.transfer.approve') ||
    has('assets.transfer.dispatch') ||
    has('assets.transfer.receive')
  ) {
    const clauses: string[] = [];
    const args: Array<string | number> = [orgId];
    if (scope === 'org') {
      if (has('assets.transfer.approve')) {
        clauses.push("(tr.status = 'REQUESTED' AND tr.requested_by <> ?)");
        args.push(userId);
      }
      if (has('assets.transfer.dispatch')) clauses.push("tr.status = 'APPROVED'");
      if (has('assets.transfer.receive')) {
        clauses.push("(tr.status = 'DISPATCHED' AND tr.dispatched_by <> ?)");
        args.push(userId);
      }
    } else if (scope === 'station') {
      if (has('assets.transfer.dispatch')) {
        clauses.push("(tr.status = 'APPROVED' AND fs.station_manager_id = ?)");
        args.push(userId);
      }
      if (has('assets.transfer.receive')) {
        clauses.push(
          "(tr.status = 'DISPATCHED' AND ts.station_manager_id = ? AND tr.dispatched_by <> ?)",
        );
        args.push(userId, userId);
      }
    }
    if (clauses.length)
      add(
        'assetTransfers',
        'asset_transfer',
        'Review asset transfer',
        `tr.id, (SELECT a.tag FROM assets a WHERE a.org_id = tr.org_id AND a.id = tr.asset_id) || ' · ' || fs.name || ' → ' || ts.name`,
        (id) => '/admin/assets/transfers/' + id,
        `FROM asset_transfers tr
        JOIN stations fs ON fs.id = tr.from_station_id AND fs.org_id = tr.org_id
        JOIN stations ts ON ts.id = tr.to_station_id AND ts.org_id = tr.org_id
        WHERE tr.org_id = ? AND (${clauses.join(' OR ')})`,
        args,
      );
  }

  return statements;
}

/** Run one batched, read-only request. Multiple independent PM states add up. */
export async function getPendingNavigationCounts(
  db: Client,
  actor: PendingNavActor,
  today: string,
): Promise<PendingNavCounts> {
  const plan = pendingNavigationPlan(actor, today);
  if (!plan.length) return {};
  const results = await db.batch(
    plan.map(({ sql, args }) => ({ sql, args })),
    'read',
  );
  const counts: PendingNavCounts = {};
  for (let i = 0; i < plan.length; i++) {
    const n = Number(results[i]?.rows[0]?.n ?? 0);
    if (Number.isSafeInteger(n) && n > 0) counts[plan[i].key] = (counts[plan[i].key] ?? 0) + n;
  }
  return counts;
}

function workAction(key: PendingNavKey, status: string, fallback: string) {
  if (key === 'stationConfirmations')
    return status === 'TECH_ACCEPTED' ? 'Confirm arrival' : 'Review completed work';
  if (key === 'workorders') {
    if (status === 'CONTRACTOR_NOTIFIED') return 'Respond to work order';
    if (status === 'CONTRACTOR_ACCEPTED') return 'Assign technician';
    if (status === 'TECH_ASSIGNED') return 'Review assigned job';
    if (status === 'TECH_ACCEPTED') return 'Request arrival confirmation';
    if (status === 'TECH_ONSITE') return 'Review on-site work';
    if (status === 'IN_PROGRESS') return 'Complete job';
  }
  return fallback;
}

export async function getPendingActions(db: Client, actor: PendingNavActor, today: string) {
  const plan = pendingNavigationPlan(actor, today);
  if (!plan.length) return [];
  const results = await db.batch(
    plan.map(({ recordsSql, args }) => ({ sql: recordsSql, args })),
    'read',
  );
  const records = results.flatMap(({ rows }, i) => {
    const { key, kind, action, path } = plan[i];
    return rows.map((row) => ({
      key, kind,
      id: String(row.task_id ?? row[0]),
      due: row.due_date == null ? null : String(row.due_date),
      action: workAction(key, String(row.status), action),
      label: String(row.label ?? row[0]),
      href: path(encodeURIComponent(String(row[0]))),
    }));
  });

  // Invitations use only the contractor's own due date. The internal RFQ
  // projection includes other bidders and must never reach this queue.
  const tasks = await queueTasks(db, actor.orgId, records.flatMap(({kind, id}) =>
    kind === 'invitation' || kind === 'cost_intake' ? [] : [{kind, id}]));
  return records.map(({kind, id, due, ...record}) => ({
    ...record, id,
    kind: kind === 'invitation' ? 'rfq' as const : kind === 'cost_intake' ? 'work_cost' as const : kind,
    task: kind === 'invitation' ? invitationStep(due) : kind === 'cost_intake' ? costIntakeStep : tasks.get(kind + ':' + id),
  }));
}
