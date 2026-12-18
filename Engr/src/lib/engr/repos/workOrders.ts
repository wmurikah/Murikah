import { eatParts } from '../time.ts';
/**
 * Request-based orders start as drafts. A second authorised user releases the
 * order, marks the request assigned and notifies the contractor in one transaction.
 */
import type { Client } from '@libsql/client/web';
import type { StationPin } from '../stationPin';
import { portalActions, contractorReady, requestDraft, pendingArrival, type DraftInfo } from './workOrderQueues.ts';
import { assignmentKey } from './adminSlas.ts';
import { enqueue } from '../notify';
import type { WoStatus } from '../workflow/workOrderState';

const newId = (): string => crypto.randomUUID().replace(/-/g, '');

function isUniqueViolation(err: unknown): boolean {
  const text = String(err instanceof Error ? err.message : err);
  return text.includes('UNIQUE') || text.includes('SQLITE_CONSTRAINT');
}

export interface CreateWorkOrderInput {
  replacesId?: string;
  requestId: string;
  contractorId: string;
  slaId: string | null;
}

export type CreateWorkOrderResult =
  | { ok: true; workOrderId: string; woNo: string }
  | { ok: false; code: 'not_found' | 'invalid' | 'conflict' | 'forbidden'; message: string };

async function countWoForYear(db: Client, orgId: string, year: number): Promise<number> {
  const res = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM work_orders WHERE org_id = ? AND wo_no LIKE ?`,
    args: [orgId, `WO-${year}-%`],
  });
  return Number(res.rows[0]?.n ?? 0);
}

export async function createWorkOrderFromRequest(
  db: Client,
  ctx: { orgId: string; userId: string },
  input: CreateWorkOrderInput,
): Promise<CreateWorkOrderResult> {
  const { orgId } = ctx;

  const reqRes = await db.execute({
    sql: `SELECT id, station_id, asset_id, category_id, status FROM service_requests
           WHERE id = ? AND org_id = ? AND deleted_at IS NULL LIMIT 1`,
    args: [input.requestId, orgId],
  });
  const request = reqRes.rows[0];
  if (!request) return { ok: false, code: 'not_found', message: 'Request not found.' };
  if (String(request.status) !== 'ACCEPTED') {
    return {
      ok: false,
      code: 'conflict',
      message: 'The request must be accepted before assignment.',
    };
  }
  const stationId = String(request.station_id);
  const categoryId = request.category_id === null ? null : String(request.category_id);
  const assetId = request.asset_id == null ? null : String(request.asset_id);

  const contractorRes = await db.execute({
    sql: `SELECT id, is_prequalified, status FROM contractors
           WHERE id = ? AND org_id = ? AND deleted_at IS NULL LIMIT 1`,
    args: [input.contractorId, orgId],
  });
  const contractor = contractorRes.rows[0];
  if (!contractor) return { ok: false, code: 'invalid', message: 'Contractor not found.' };
  if (Number(contractor.is_prequalified) !== 1 || String(contractor.status) !== 'ACTIVE') {
    return {
      ok: false,
      code: 'invalid',
      message: 'The contractor is not pre-qualified and active.',
    };
  }

  const coverage = await db.execute({
    sql: `SELECT
            (SELECT COUNT(*) FROM contractor_stations
              WHERE org_id = ? AND contractor_id = ? AND station_id = ?) AS by_station,
            (SELECT COUNT(*) FROM contractor_categories
              WHERE org_id = ? AND contractor_id = ? AND category_id = ?) AS by_category`,
    args: [orgId, input.contractorId, stationId, orgId, input.contractorId, categoryId],
  });
  const cov = coverage.rows[0];
  const covered = Number(cov?.by_station ?? 0) > 0 || Number(cov?.by_category ?? 0) > 0;
  if (!covered) {
    return {
      ok: false,
      code: 'invalid',
      message: 'The contractor does not cover this location or category.',
    };
  }

  let slaId: string | null = null;
  if (input.slaId) {
    const slaRes = await db.execute({
      sql: `SELECT id FROM slas WHERE id = ? AND org_id = ? LIMIT 1`,
      args: [input.slaId, orgId],
    });
    slaId = slaRes.rows[0] ? input.slaId : null;
  }

  const year = eatParts(new Date()).year;
  const base = await countWoForYear(db, orgId, year);

  for (let attempt = 0; attempt < 5; attempt++) {
    const woNo = `WO-${year}-${String(base + 1 + attempt).padStart(4, '0')}`;
    const id = newId();
    const tx = await db.transaction('write');
    try {
      // A replacement is a new draft. The request and prior order stay linked
      // through request_id and the workorder.create audit event records the exact predecessor.
      const current = (await tx.execute({
        sql: `SELECT sr.status, (SELECT id FROM work_orders wo WHERE wo.org_id=sr.org_id
                AND wo.request_id=sr.id AND wo.deleted_at IS NULL AND wo.status='CONTRACTOR_REJECTED'
                ORDER BY wo.created_at DESC,wo.rowid DESC LIMIT 1) AS rejected
              FROM service_requests sr WHERE sr.id=? AND sr.org_id=? AND sr.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM work_orders wo WHERE wo.request_id=sr.id AND wo.org_id=sr.org_id
                AND wo.deleted_at IS NULL AND wo.status NOT IN ('CONTRACTOR_REJECTED','CANCELLED'))
              AND NOT EXISTS (SELECT 1 FROM rfqs rq WHERE rq.org_id=sr.org_id AND rq.request_id=sr.id
                AND rq.status IN ('OPEN','SENT_TO_PROCUREMENT'))`,
        args: [input.requestId,orgId],
      })).rows[0];
      if (current?.status !== 'ACCEPTED' || (current.rejected ?? '') !== (input.replacesId ?? '')) {
        await tx.rollback();
        return { ok:false, code:'conflict', message:'Review the current work order or RFQ before preparing another assignment.' };
      }
      if (input.replacesId && (await tx.execute({
        sql:'SELECT 1 FROM work_orders WHERE org_id=? AND id=? AND contractor_id=?',
        args:[orgId,input.replacesId,input.contractorId],
      })).rows.length) {
        await tx.rollback();
        return {ok:false,code:'invalid',message:'Choose a different contractor for the replacement.'};
      }

      await tx.execute({
        sql: `INSERT INTO work_orders
                (id, org_id, wo_no, request_id, station_id, asset_id, category_id, contractor_id, sla_id,
                 source, assignment_basis, status, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUEST', 'PREDEFINED_RATE', 'CREATED', ?)`,
        args: [
          id,
          orgId,
          woNo,
          input.requestId,
          stationId,
          assetId,
          categoryId,
          input.contractorId,
          slaId,
          ctx.userId,
        ],
      });

      await tx.execute({
        sql: `INSERT INTO audit_logs
                (org_id, actor_user_id, action, entity_type, entity_id, after_json)
              VALUES (?, ?, 'workorder.create', 'work_order', ?, ?)`,
        args: [orgId, ctx.userId, id, JSON.stringify({ wo_no: woNo, status: 'CREATED', replaces: input.replacesId })],
      });

      await tx.commit();
      return { ok: true, workOrderId: id, woNo };
    } catch (err) {
      await tx.rollback();
      if (isUniqueViolation(err) && attempt < 4) continue;
      throw err;
    }
  }
  return { ok: false, code: 'conflict', message: 'Could not allocate a work order number.' };
}

/** Manager release of an engineer-created draft. Maker/checker is enforced by
 * requiring a different actor from work_orders.created_by. */
export async function assignWorkOrderDraft(
  db: Client,
  ctx: { orgId: string; userId: string },
  requestId: string,
  workOrderId: string,
): Promise<CreateWorkOrderResult> {
  const rowResult = await db.execute({
    sql: `SELECT wo.id, wo.wo_no, wo.created_by, wo.contractor_id, wo.status, sr.status AS request_status,
                 (${contractorReady}) AS ready
            FROM work_orders wo
            JOIN service_requests sr ON sr.id = wo.request_id AND sr.org_id = wo.org_id
           WHERE wo.id = ? AND wo.request_id = ? AND wo.org_id = ? AND wo.deleted_at IS NULL
             AND wo.source = 'REQUEST' AND sr.deleted_at IS NULL
           LIMIT 1`,
    args: [workOrderId, requestId, ctx.orgId],
  });
  const row = rowResult.rows[0];
  if (!row) return { ok: false, code: 'not_found', message: 'Work order draft not found.' };
  if (String(row.created_by) === ctx.userId) {
    return { ok: false, code: 'forbidden', message: 'The work order maker cannot assign it.' };
  }
  if (String(row.status) !== 'CREATED' || String(row.request_status) !== 'ACCEPTED') {
    return { ok: false, code: 'conflict', message: 'This work order is not ready for assignment.' };
  }
  const contractorId = row.contractor_id == null ? null : String(row.contractor_id);
  if (!contractorId) {
    return { ok: false, code: 'invalid', message: 'Choose a contractor before assignment.' };
  }
  if (!Number(row.ready)) {
    return { ok: false, code: 'invalid', message: 'Check contractor eligibility and portal access before assignment.' };
  }

  const now = new Date().toISOString();
  const tx = await db.transaction('write');
  try {
    const assigned = await tx.execute({
      sql: `UPDATE work_orders AS wo SET status = 'CONTRACTOR_NOTIFIED', updated_at = ?
             WHERE id = ? AND org_id = ? AND created_by <> ? AND request_id = ? AND contractor_id = ?
               AND deleted_at IS NULL AND ${requestDraft} AND ${contractorReady}`,
      args: [now, workOrderId, ctx.orgId, ctx.userId, requestId, contractorId],
    });
    const moved = await tx.execute({
      sql: `UPDATE service_requests SET status = 'ASSIGNED', updated_at = ?
             WHERE id = ? AND org_id = ? AND status = 'ACCEPTED'`,
      args: [now, requestId, ctx.orgId],
    });
    if (!assigned.rowsAffected || !moved.rowsAffected) {
      await tx.rollback();
      return { ok: false, code: 'conflict', message: 'The request changed before assignment.' };
    }
    await tx.execute({
      sql: `INSERT INTO audit_logs
              (org_id, actor_user_id, action, entity_type, entity_id, before_json, after_json)
            VALUES (?, ?, 'workorder.assign', 'work_order', ?, ?, ?)`,
      args: [
        ctx.orgId,
        ctx.userId,
        workOrderId,
        JSON.stringify({ status: 'CREATED' }),
        JSON.stringify({ status: 'CONTRACTOR_NOTIFIED', contractor_id: contractorId }),
      ],
    });
    await enqueue(tx, ctx.orgId, {
      recipientType: 'contractor',
      recipientId: contractorId,
      templateKey: 'workorder.assigned',
      subject: `New work order ${String(row.wo_no)}`,
      body: `Work order ${String(row.wo_no)} has been assigned to you. Please accept or reject it.`,
      entityType: 'work_order',
      entityId: workOrderId,
    });
    await tx.commit();
    return { ok: true, workOrderId, woNo: String(row.wo_no) };
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}

// ---- reads ------------------------------------------------------------------

export interface WorkOrderListRow {
  scope: string | null;
  priority: string | null;
  draft?: DraftInfo;
  source: string;
  assignmentDueAt: string | null;
  arrivalPending: boolean;
  id: string;
  woNo: string;
  status: string;
  stationName: string;
  contractorName: string | null;
  technicianName: string | null;
  createdAt: string;
}

export interface WorkOrderDetail extends WorkOrderListRow, StationPin {
  address: string | null;
  breakdown: string | null;
  equipment: string | null;
  stationId: string;
  stationManagerId: string | null;
  contractorId: string | null;
  contractorPortalUserId: string | null;
  technicianId: string | null;
  technicianPortalUserId: string | null;
  slaName: string | null;
  pmOccurrenceId: string | null;
  requestId: string | null;
  requestNo: string | null;
  assignmentBasis: string;
  createdBy: string;
  contractorAcceptedAt: string | null;
  techAssignedAt: string | null;
  techAcceptedAt: string | null;
  onsiteAt: string | null;
  closedAt: string | null;
  cancelledAt: string | null;
  declinedAt: string | null;
}

const DRAFT_FIELDS = `CASE WHEN ${requestDraft} THEN wo.request_id END AS draft_request,
  CASE WHEN ${requestDraft} THEN (${contractorReady}) END AS draft_ready`;

const assignmentFields = `wo.contractor_accepted_at, CASE WHEN wo.status = 'CONTRACTOR_ACCEPTED'
  THEN (SELECT value_json FROM org_settings os WHERE os.org_id = wo.org_id
    AND os.key = '${assignmentKey}' || wo.sla_id) END AS assignment_hours`;

const listSelect = (internal = false) => `
  SELECT wo.id, wo.wo_no, wo.status, wo.created_at, wo.source, ${assignmentFields},
         (${pendingArrival}) AS arrival_pending,
         ${internal ? 'wo.created_by, ' + DRAFT_FIELDS + ',' : ''}
         s.name AS station_name,
         c.name AS contractor_name,
         t.full_name AS technician_name, COALESCE(r.issue, ps.name) AS scope, r.priority
    FROM work_orders wo
    JOIN stations s ON s.id = wo.station_id AND s.org_id = wo.org_id
    LEFT JOIN contractors c ON c.id = wo.contractor_id AND c.org_id = wo.org_id
    LEFT JOIN technicians t ON t.id = wo.technician_id AND t.org_id = wo.org_id
    LEFT JOIN service_requests r ON r.id = wo.request_id AND r.org_id = wo.org_id
    LEFT JOIN pm_occurrences po ON po.id = wo.pm_occurrence_id AND po.org_id = wo.org_id
    LEFT JOIN pm_schedules ps ON ps.id = po.pm_schedule_id AND ps.org_id = wo.org_id
   WHERE wo.org_id = ? AND wo.deleted_at IS NULL`;

function mapListRow(row: Record<string, unknown>): WorkOrderListRow {
  const hours = Number(row.assignment_hours);
  const due = new Date(Date.parse(String(row.contractor_accepted_at)) + hours * 3600000);
  return {
    source: String(row.source),
    assignmentDueAt: hours > 0 && Number.isFinite(due.getTime()) ? due.toISOString() : null,
    id: String(row.id),
    scope: row.scope == null ? null : String(row.scope),
    priority: row.priority == null ? null : String(row.priority),
    woNo: String(row.wo_no),
    arrivalPending: Number(row.arrival_pending) === 1,
    draft: row.draft_request
      ? {
          requestId: String(row.draft_request),
          createdBy: String(row.created_by),
          ready: Number(row.draft_ready) === 1,
        }
      : undefined,
    status: String(row.status),
    stationName: String(row.station_name),
    contractorName: row.contractor_name == null ? null : String(row.contractor_name),
    technicianName: row.technician_name == null ? null : String(row.technician_name),
    createdAt: String(row.created_at),
  };
}

export async function listForEngineer(
  db: Client,
  orgId: string,
  status?: string,
  station?: string,
  reviewerId?: string,
  openOnly = false,
): Promise<WorkOrderListRow[]> {
  const args: string[] = [orgId];
  let sql = listSelect(true);
  if (status) {
    sql += ' AND wo.status = ?';
    args.push(status);
  }
  if (station) {
    sql += ' AND wo.station_id = ?';
    args.push(station);
  }
  if (reviewerId) {
    sql += ` AND ${requestDraft} AND wo.created_by <> ? AND ${contractorReady}`;
    args.push(reviewerId);
  }
  if (openOnly) {
    args.push(orgId);
    sql += ' AND wo.id IN (SELECT id FROM v_open_work_orders WHERE org_id = ?)';
  }
  sql += ' ORDER BY wo.created_at DESC, wo.id';
  const res = await db.execute({ sql, args });
  return res.rows.map((r) => mapListRow(r as Record<string, unknown>));
}

export async function listForContractor(
  db: Client,
  orgId: string,
  userId: string,
  actionPerms?: readonly string[],
): Promise<WorkOrderListRow[]> {
  const res = await db.execute({
    sql: `${listSelect()}
            AND wo.contractor_id IN (SELECT id FROM contractors WHERE org_id = ? AND portal_user_id = ?)
            ${actionPerms ? `AND (${portalActions('contractor', actionPerms).sql})` : ''}
       ORDER BY (wo.status = 'CONTRACTOR_NOTIFIED') DESC, wo.created_at DESC, wo.id`,
    args: [orgId, orgId, userId],
  });
  return res.rows.map((r) => mapListRow(r as Record<string, unknown>));
}

export async function listForTechnician(
  db: Client,
  orgId: string,
  userId: string,
  actionPerms?: readonly string[],
): Promise<WorkOrderListRow[]> {
  const res = await db.execute({
    sql: `${listSelect()}
            AND wo.technician_id IN (SELECT id FROM technicians WHERE org_id = ? AND portal_user_id = ?)
            ${actionPerms ? `AND (${portalActions('technician', actionPerms).sql})` : ''}
       ORDER BY wo.created_at DESC, wo.id`,
    args: [orgId, orgId, userId],
  });
  return res.rows.map((r) => mapListRow(r as Record<string, unknown>));
}

// Station managers see the work orders at their stations that await an arrival or
// a closure confirmation, the two actions they perform.
export async function listForStationManager(
  db: Client,
  orgId: string,
  userId: string,
  pendingOnly = true,
): Promise<WorkOrderListRow[]> {
  const pending = pendingOnly
    ? `AND ((${pendingArrival}) OR wo.status = 'WORK_DONE_PENDING_CONFIRM')`
    : '';
  const res = await db.execute({
    sql: `${listSelect()}
            AND s.station_manager_id = ?
            ${pending}
       ORDER BY wo.created_at DESC, wo.id`,
    args: [orgId, userId],
  });
  return res.rows.map((r) => mapListRow(r as Record<string, unknown>));
}

export async function getWorkOrderDetail(
  db: Pick<Client, 'execute'>,
  orgId: string,
  id: string,
  internal = false,
): Promise<WorkOrderDetail | null> {
  const res = await db.execute({
    sql: `SELECT wo.id, wo.wo_no, wo.status, wo.created_at, wo.source, wo.assignment_basis,
                 (${pendingArrival}) AS arrival_pending,
                 ${internal ? DRAFT_FIELDS + ',' : ''}
                 wo.created_by, wo.station_id, wo.contractor_id, wo.technician_id, wo.sla_id,
                 wo.pm_occurrence_id, wo.request_id, ${assignmentFields}, wo.tech_assigned_at, wo.tech_accepted_at,
                 wo.onsite_at, wo.closed_at,
                 CASE WHEN wo.status = 'CONTRACTOR_REJECTED' THEN (
                   SELECT MAX(a.created_at) FROM audit_logs a
                    WHERE a.org_id = wo.org_id AND a.entity_type = 'work_order'
                      AND a.entity_id = wo.id AND a.action = 'contractor_reject'
                 ) END AS declined_at,
                 CASE WHEN wo.status = 'CANCELLED' THEN (
                   SELECT MAX(a.created_at) FROM audit_logs a
                    WHERE a.org_id = wo.org_id AND a.entity_type = 'work_order'
                      AND a.entity_id = wo.id AND a.action = 'cancel'
                 ) END AS cancelled_at,
                 s.name AS station_name, s.station_manager_id AS station_manager_id,
                 c.name AS contractor_name, c.portal_user_id AS contractor_portal_user_id,
                 t.full_name AS technician_name, t.portal_user_id AS technician_portal_user_id,
                 sla.name AS sla_name, r.request_no AS request_no, s.latitude, s.longitude, s.address,
                 COALESCE(r.issue, ps.name) AS scope, r.nature_of_breakdown, r.priority,
                 a.tag AS asset_tag, a.name AS asset_name, cat.name AS category_name
            FROM work_orders wo
            JOIN stations s ON s.id = wo.station_id AND s.org_id = wo.org_id
            LEFT JOIN contractors c ON c.id = wo.contractor_id AND c.org_id = wo.org_id
            LEFT JOIN technicians t ON t.id = wo.technician_id AND t.org_id = wo.org_id
            LEFT JOIN slas sla ON sla.id = wo.sla_id AND sla.org_id = wo.org_id
            LEFT JOIN service_requests r ON r.id = wo.request_id AND r.org_id = wo.org_id
            LEFT JOIN assets a ON a.id = wo.asset_id AND a.org_id = wo.org_id
            LEFT JOIN asset_categories cat ON cat.id = wo.category_id AND cat.org_id = wo.org_id
            LEFT JOIN pm_occurrences po ON po.id = wo.pm_occurrence_id AND po.org_id = wo.org_id
            LEFT JOIN pm_schedules ps ON ps.id = po.pm_schedule_id AND ps.org_id = wo.org_id
           WHERE wo.id = ? AND wo.org_id = ? AND wo.deleted_at IS NULL LIMIT 1`,
    args: [id, orgId],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...mapListRow(row),
    status: String(row.status) as WoStatus,
    stationId: String(row.station_id),
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude),
    address: row.address == null ? null : String(row.address),
    breakdown: row.nature_of_breakdown == null ? null : String(row.nature_of_breakdown),
    equipment: [row.asset_tag, row.asset_name].filter(Boolean).join(' · ') ||
      (row.category_name == null ? null : String(row.category_name)),
    stationManagerId: row.station_manager_id == null ? null : String(row.station_manager_id),
    contractorId: row.contractor_id == null ? null : String(row.contractor_id),
    contractorPortalUserId:
      row.contractor_portal_user_id == null ? null : String(row.contractor_portal_user_id),
    technicianId: row.technician_id == null ? null : String(row.technician_id),
    technicianPortalUserId:
      row.technician_portal_user_id == null ? null : String(row.technician_portal_user_id),
    slaName: row.sla_name == null ? null : String(row.sla_name),
    pmOccurrenceId: row.pm_occurrence_id == null ? null : String(row.pm_occurrence_id),
    requestId: row.request_id == null ? null : String(row.request_id),
    requestNo: row.request_no == null ? null : String(row.request_no),
    source: String(row.source),
    assignmentBasis: String(row.assignment_basis),
    createdBy: String(row.created_by),
    contractorAcceptedAt:
      row.contractor_accepted_at == null ? null : String(row.contractor_accepted_at),
    techAssignedAt: row.tech_assigned_at == null ? null : String(row.tech_assigned_at),
    techAcceptedAt: row.tech_accepted_at == null ? null : String(row.tech_accepted_at),
    onsiteAt: row.onsite_at == null ? null : String(row.onsite_at),
    declinedAt: row.declined_at == null ? null : String(row.declined_at),
    cancelledAt: row.cancelled_at == null ? null : String(row.cancelled_at),
    closedAt: row.closed_at == null ? null : String(row.closed_at),
  };
}

export type WorkOrderReadScope = 'org' | 'station' | 'contractor' | 'technician';

/**
 * Load a work order only when it belongs to the current portal actor. The
 * organisation condition is always applied by getWorkOrderDetail; these
 * relationship checks prevent same-tenant users from opening another portal
 * actor's record by copying its URL or calling the JSON endpoint directly.
 */
export async function getWorkOrderForActor(
  db: Pick<Client, 'execute'>,
  orgId: string,
  id: string,
  scope: WorkOrderReadScope,
  userId: string,
): Promise<WorkOrderDetail | null> {
  const detail = await getWorkOrderDetail(db, orgId, id, scope === 'org');
  if (!detail || scope === 'org') return detail;
  if (scope === 'station') return detail.stationManagerId === userId ? detail : null;
  if (scope === 'contractor') return detail.contractorPortalUserId === userId ? detail : null;
  return detail.technicianPortalUserId === userId ? detail : null;
}
