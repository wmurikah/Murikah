import { eatParts } from '../time.ts';
/**
 * Local purchase order (LPO) repository. An LPO groups several work orders across
 * different stations for one contractor, so the trip can carry a single mileage
 * claim. Attaching a work order only sets its lpo_id; its state-machine status is
 * never written here. Every query is org-scoped.
 */
import type { Client } from '@libsql/client/web';
import { enqueue } from '../notify.ts';
import { independentActor } from '../workflow/makerChecker.ts';

const newId = (): string => crypto.randomUUID().replace(/-/g, '');

function isUniqueViolation(err: unknown): boolean {
  const text = String(err instanceof Error ? err.message : err);
  return text.includes('UNIQUE') || text.includes('SQLITE_CONSTRAINT');
}

const OPEN_WO_STATUSES = "('CLOSED','CANCELLED')"; // closed set, for the close guard

export type LpoResult =
  | { ok: true; lpoId: string; lpoNo: string }
  | { ok: false; code: 'not_found' | 'invalid' | 'conflict'; message: string };

export type WoInLpoResult =
  | { ok: true; workOrderId: string; woNo: string }
  | { ok: false; code: 'not_found' | 'invalid' | 'conflict'; message: string };

export type SimpleResult =
  | { ok: true }
  | { ok: false; code: 'not_found' | 'invalid' | 'conflict'; message: string };

async function countLpoForYear(db: Client, orgId: string, year: number): Promise<number> {
  const res = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM lpos WHERE org_id = ? AND lpo_no LIKE ?`,
    args: [orgId, `LPO-${year}-%`],
  });
  return Number(res.rows[0]?.n ?? 0);
}

async function countWoForYear(db: Client, orgId: string, year: number): Promise<number> {
  const res = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM work_orders WHERE org_id = ? AND wo_no LIKE ?`,
    args: [orgId, `WO-${year}-%`],
  });
  return Number(res.rows[0]?.n ?? 0);
}

export async function createLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  input: { contractorId: string; baseStationId: string | null },
): Promise<LpoResult> {
  const { orgId } = ctx;
  const contractor = await db.execute({
    sql: `SELECT id FROM contractors WHERE id = ? AND org_id = ? AND deleted_at IS NULL AND status = 'ACTIVE' LIMIT 1`,
    args: [input.contractorId, orgId],
  });
  if (!contractor.rows[0]) {
    return { ok: false, code: 'invalid', message: 'Choose an active contractor.' };
  }

  if (input.baseStationId) {
    const station = await db.execute({
      sql: `SELECT 1 FROM stations
             WHERE id = ? AND org_id = ? AND deleted_at IS NULL AND status = 'ACTIVE' LIMIT 1`,
      args: [input.baseStationId, orgId],
    });
    if (!station.rows[0]) {
      return { ok: false, code: 'invalid', message: 'Choose an active base station.' };
    }
  }

  const year = eatParts(new Date()).year;
  const base = await countLpoForYear(db, orgId, year);

  for (let attempt = 0; attempt < 5; attempt++) {
    const lpoNo = `LPO-${year}-${String(base + 1 + attempt).padStart(4, '0')}`;
    const id = newId();
    const tx = await db.transaction('write');
    try {
      await tx.execute({
        sql: `INSERT INTO lpos (id, org_id, lpo_no, contractor_id, created_by, base_station_id, status)
              VALUES (?, ?, ?, ?, ?, ?, 'OPEN')`,
        args: [id, orgId, lpoNo, input.contractorId, ctx.userId, input.baseStationId],
      });
      await tx.execute({
        sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
              VALUES (?, ?, 'lpo.create', 'lpo', ?, ?)`,
        args: [orgId, ctx.userId, id, JSON.stringify({ lpo_no: lpoNo })],
      });
      await tx.commit();
      return { ok: true, lpoId: id, lpoNo };
    } catch (err) {
      await tx.rollback();
      if (isUniqueViolation(err) && attempt < 4) continue;
      throw err;
    }
  }
  return { ok: false, code: 'conflict', message: 'Could not allocate an LPO number.' };
}

interface LpoCore {
  id: string;
  contractorId: string;
  baseStationId: string | null;
  status: string;
  submittedAt: string | null;
  submittedBy: string | null;
  createdBy: string;
}

async function loadLpo(db: Client, orgId: string, lpoId: string): Promise<LpoCore | null> {
  const res = await db.execute({
    sql: `SELECT id, contractor_id, base_station_id, status, submitted_at, submitted_by, created_by
            FROM lpos WHERE id = ? AND org_id = ? LIMIT 1`,
    args: [lpoId, orgId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    contractorId: String(row.contractor_id),
    baseStationId: row.base_station_id == null ? null : String(row.base_station_id),
    status: String(row.status),
    submittedAt: row.submitted_at == null ? null : String(row.submitted_at),
    submittedBy: row.submitted_by == null ? null : String(row.submitted_by),
    createdBy: String(row.created_by),
  };
}

/**
 * Create a new work order inside the LPO on predefined rates, at its own station,
 * as a CREATED draft. Issuing the LPO moves every attached draft work order to
 * CONTRACTOR_NOTIFIED atomically; the state machine owns every later change.
 */
export async function createWorkOrderInLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  input: {
    lpoId: string;
    stationId: string;
    assetId?: string | null;
    categoryId: string | null;
    slaId: string | null;
    mileageReferenceStationId: string | null;
  },
): Promise<WoInLpoResult> {
  const { orgId } = ctx;
  const lpo = await loadLpo(db, orgId, input.lpoId);
  if (!lpo) return { ok: false, code: 'not_found', message: 'LPO not found.' };
  if (lpo.createdBy !== ctx.userId) {
    return { ok: false, code: 'conflict', message: 'Only the LPO maker can edit this draft.' };
  }
  if (lpo.status !== 'OPEN' || lpo.submittedAt) {
    return { ok: false, code: 'conflict', message: 'This LPO is not open for new work orders.' };
  }
  const station = await db.execute({
    sql: `SELECT id FROM stations
           WHERE id = ? AND org_id = ? AND deleted_at IS NULL AND status = 'ACTIVE' LIMIT 1`,
    args: [input.stationId, orgId],
  });
  if (!station.rows[0]) return { ok: false, code: 'invalid', message: 'Choose a valid station.' };

  const references = await db.execute({
    sql: `SELECT
            CASE WHEN ? IS NULL THEN 1 ELSE EXISTS(
              SELECT 1 FROM asset_categories WHERE id = ? AND org_id = ?
            ) END AS valid_category,
            CASE WHEN ? IS NULL THEN 1 ELSE EXISTS(
              SELECT 1 FROM slas WHERE id = ? AND org_id = ?
            ) END AS valid_sla,
            CASE WHEN ? IS NULL THEN 1 ELSE EXISTS(
              SELECT 1 FROM stations
               WHERE id = ? AND org_id = ? AND deleted_at IS NULL AND status = 'ACTIVE'
            ) END AS valid_mileage_station`,
    args: [
      input.categoryId,
      input.categoryId,
      orgId,
      input.slaId,
      input.slaId,
      orgId,
      input.mileageReferenceStationId,
      input.mileageReferenceStationId,
      orgId,
    ],
  });
  const reference = references.rows[0];
  if (
    Number(reference?.valid_category ?? 0) !== 1 ||
    Number(reference?.valid_sla ?? 0) !== 1 ||
    Number(reference?.valid_mileage_station ?? 0) !== 1
  ) {
    return {
      ok: false,
      code: 'invalid',
      message: 'One of the selected work-order options is not available in this organisation.',
    };
  }

  if (input.assetId) {
    const matched = await db.execute({
      sql: `SELECT 1 FROM assets WHERE id = ? AND org_id = ? AND station_id = ? AND deleted_at IS NULL LIMIT 1`,
      args: [input.assetId, orgId, input.stationId],
    });
    if (!matched.rows.length) return { ok: false, code: 'invalid', message: 'The asset does not belong to the chosen station.' };
  }
  const year = eatParts(new Date()).year;
  const base = await countWoForYear(db, orgId, year);
  for (let attempt = 0; attempt < 5; attempt++) {
    const woNo = `WO-${year}-${String(base + 1 + attempt).padStart(4, '0')}`;
    const id = newId();
    const tx = await db.transaction('write');
    try {
      await tx.execute({
        sql: `INSERT INTO work_orders
                (id, org_id, wo_no, lpo_id, station_id, asset_id, base_station_id, mileage_reference_station_id,
                 category_id, contractor_id, sla_id, source, assignment_basis, status, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LPO', 'PREDEFINED_RATE', 'CREATED', ?)`,
        args: [
          id,
          orgId,
          woNo,
          input.lpoId,
          input.stationId,
          input.assetId ?? null,
          lpo.baseStationId,
          input.mileageReferenceStationId,
          input.categoryId,
          lpo.contractorId,
          input.slaId,
          ctx.userId,
        ],
      });
      await tx.execute({
        sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
              VALUES (?, ?, 'workorder.create', 'work_order', ?, ?)`,
        args: [
          orgId,
          ctx.userId,
          id,
          JSON.stringify({
            wo_no: woNo,
            status: 'CREATED',
            source: 'LPO',
            lpo_id: input.lpoId,
          }),
        ],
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

/** Attach an existing work order for the same contractor to the LPO. */
export async function attachWorkOrder(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
  workOrderId: string,
): Promise<SimpleResult> {
  const { orgId } = ctx;
  const lpo = await loadLpo(db, orgId, lpoId);
  if (!lpo) return { ok: false, code: 'not_found', message: 'LPO not found.' };
  if (lpo.createdBy !== ctx.userId) {
    return { ok: false, code: 'conflict', message: 'Only the LPO maker can edit this draft.' };
  }
  if (lpo.status !== 'OPEN' || lpo.submittedAt) {
    return { ok: false, code: 'conflict', message: 'This LPO is not open for changes.' };
  }
  const now = new Date().toISOString();
  const tx = await db.transaction('write');
  try {
    const moved = await tx.execute({
      sql: `UPDATE work_orders SET lpo_id = ?, updated_at = ?
             WHERE id = ? AND org_id = ? AND contractor_id = ? AND lpo_id IS NULL AND deleted_at IS NULL`,
      args: [lpoId, now, workOrderId, orgId, lpo.contractorId],
    });
    if (moved.rowsAffected === 0) {
      await tx.rollback();
      return {
        ok: false,
        code: 'conflict',
        message: 'That work order is not available to attach, or belongs to another contractor.',
      };
    }
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'lpo.attach', 'work_order', ?, ?)`,
      args: [orgId, ctx.userId, workOrderId, JSON.stringify({ lpo_id: lpoId })],
    });
    await tx.commit();
    return { ok: true };
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}

/** Submit an open draft for manager approval. Further editing is then locked. */
export async function submitLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
): Promise<SimpleResult> {
  const now = new Date().toISOString();
  const moved = await db.execute({
    sql: `UPDATE lpos SET submitted_at = ?, submitted_by = ?, updated_at = ?
           WHERE id = ? AND org_id = ? AND status = 'OPEN'
             AND created_by = ? AND submitted_at IS NULL AND issued_at IS NULL
             AND EXISTS (SELECT 1 FROM work_orders wo WHERE wo.lpo_id = lpos.id AND wo.org_id = lpos.org_id)`,
    args: [now, ctx.userId, now, lpoId, ctx.orgId, ctx.userId],
  });
  if (moved.rowsAffected === 0) {
    return {
      ok: false,
      code: 'conflict',
      message: 'Add at least one work order, or this LPO was already submitted.',
    };
  }
  await db.execute({
    sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
          VALUES (?, ?, 'lpo.submit', 'lpo', ?, ?)`,
    args: [ctx.orgId, ctx.userId, lpoId, JSON.stringify({ submitted_at: now })],
  });
  return { ok: true };
}

/** Approve a submitted LPO. The maker may not approve their own draft. */
export async function approveLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
): Promise<SimpleResult> {
  const lpo = await loadLpo(db, ctx.orgId, lpoId);
  if (!lpo) return { ok: false, code: 'not_found', message: 'LPO not found.' };
  if (!independentActor(ctx.userId, lpo.submittedBy, lpo.createdBy)) {
    return {
      ok: false,
      code: 'conflict',
      message: 'The LPO maker cannot approve their own submission.',
    };
  }
  const now = new Date().toISOString();
  const moved = await db.execute({
    sql: `UPDATE lpos SET approved_by = ?, approved_at = ?, updated_at = ?
           WHERE id = ? AND org_id = ? AND status = 'OPEN'
             AND submitted_at IS NOT NULL AND approved_at IS NULL`,
    args: [ctx.userId, now, now, lpoId, ctx.orgId],
  });
  if (moved.rowsAffected === 0) {
    return { ok: false, code: 'conflict', message: 'This LPO is not awaiting approval.' };
  }
  await db.execute({
    sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
          VALUES (?, ?, 'lpo.approve', 'lpo', ?, ?)`,
    args: [ctx.orgId, ctx.userId, lpoId, JSON.stringify({ approved_at: now })],
  });
  return { ok: true };
}

/** Issue an approved LPO, releasing its draft work orders to the contractor. */
export async function issueLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
): Promise<SimpleResult> {
  const lpo = await loadLpo(db, ctx.orgId, lpoId);
  if (!lpo) return { ok: false, code: 'not_found', message: 'LPO not found.' };
  const now = new Date().toISOString();
  const tx = await db.transaction('write');
  try {
    const moved = await tx.execute({
      sql: `UPDATE lpos
               SET status = 'IN_PROGRESS', issued_by = ?, issued_at = ?, updated_at = ?
             WHERE id = ? AND org_id = ? AND status = 'OPEN'
               AND approved_at IS NOT NULL AND issued_at IS NULL`,
      args: [ctx.userId, now, now, lpoId, ctx.orgId],
    });
    if (moved.rowsAffected === 0) {
      await tx.rollback();
      return { ok: false, code: 'conflict', message: 'This LPO is not awaiting approval.' };
    }
    await tx.execute({
      sql: `UPDATE work_orders SET status = 'CONTRACTOR_NOTIFIED', updated_at = ?
             WHERE lpo_id = ? AND org_id = ? AND status = 'CREATED' AND deleted_at IS NULL`,
      args: [now, lpoId, ctx.orgId],
    });
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'lpo.issue', 'lpo', ?, ?)`,
      args: [ctx.orgId, ctx.userId, lpoId, JSON.stringify({ status: 'IN_PROGRESS' })],
    });
    await enqueue(tx, ctx.orgId, {
      recipientType: 'contractor',
      recipientId: lpo.contractorId,
      templateKey: 'lpo.issued',
      subject: 'A new LPO has been issued',
      body: 'An LPO and its work orders have been approved and issued to you.',
      entityType: 'lpo',
      entityId: lpoId,
    });
    await tx.commit();
    return { ok: true };
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}

/** Cancel an LPO and any attached work orders that have not begun execution. */
export async function cancelLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
  reason: string,
): Promise<SimpleResult> {
  if (!reason.trim())
    return { ok: false, code: 'invalid', message: 'A cancellation reason is required.' };
  const now = new Date().toISOString();
  const tx = await db.transaction('write');
  try {
    const moved = await tx.execute({
      sql: `UPDATE lpos SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, updated_at = ?
             WHERE id = ? AND org_id = ? AND status IN ('OPEN','IN_PROGRESS')
               AND NOT EXISTS (
                 SELECT 1 FROM work_orders wo WHERE wo.lpo_id = lpos.id AND wo.org_id = lpos.org_id
                   AND wo.status NOT IN ('CREATED','CONTRACTOR_NOTIFIED','CONTRACTOR_REJECTED','CANCELLED')
               )`,
      args: [now, reason.trim().slice(0, 500), now, lpoId, ctx.orgId],
    });
    if (moved.rowsAffected === 0) {
      await tx.rollback();
      return {
        ok: false,
        code: 'conflict',
        message: 'This LPO has active work and cannot be cancelled.',
      };
    }
    await tx.execute({
      sql: `UPDATE work_orders SET status = 'CANCELLED', updated_at = ?
             WHERE lpo_id = ? AND org_id = ? AND status IN ('CREATED','CONTRACTOR_NOTIFIED','CONTRACTOR_REJECTED')`,
      args: [now, lpoId, ctx.orgId],
    });
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'lpo.cancel', 'lpo', ?, ?)`,
      args: [ctx.orgId, ctx.userId, lpoId, JSON.stringify({ reason: reason.trim().slice(0, 500) })],
    });
    await tx.commit();
    return { ok: true };
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}

/** Close the LPO. Guarded: every attached work order must be CLOSED or CANCELLED. */
export async function closeLpo(
  db: Client,
  ctx: { orgId: string; userId: string },
  lpoId: string,
): Promise<SimpleResult> {
  const { orgId } = ctx;
  const now = new Date().toISOString();
  const res = await db.execute({
    sql: `UPDATE lpos SET status = 'CLOSED', updated_at = ?
           WHERE id = ? AND org_id = ? AND status IN ('OPEN','IN_PROGRESS')
             AND NOT EXISTS (
               SELECT 1 FROM work_orders wo
                WHERE wo.lpo_id = lpos.id AND wo.org_id = lpos.org_id
                  AND wo.deleted_at IS NULL AND wo.status NOT IN ${OPEN_WO_STATUSES}
             )`,
    args: [now, lpoId, orgId],
  });
  if (res.rowsAffected === 0) {
    return {
      ok: false,
      code: 'conflict',
      message: 'The LPO can only be closed once every work order is closed or cancelled.',
    };
  }
  await db.execute({
    sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
          VALUES (?, ?, 'lpo.close', 'lpo', ?, ?)`,
    args: [orgId, ctx.userId, lpoId, JSON.stringify({ status: 'CLOSED' })],
  });
  return { ok: true };
}

/**
 * Recompute lpos.total_minor from the approved costs available so far: approved
 * work-order costs (Prompt 6) plus the approved mileage claim. Called after
 * mileage approval; forward-compatible with the costing prompt.
 */
export async function recomputeTotal(db: Client, orgId: string, lpoId: string): Promise<void> {
  const woCosts = await db.execute({
    sql: `SELECT COALESCE(SUM(wc.total_minor), 0) AS total
            FROM work_costs wc
            JOIN work_orders wo ON wo.id = wc.work_order_id
           WHERE wo.lpo_id = ? AND wc.org_id = ? AND wc.status = 'APPROVED'`,
    args: [lpoId, orgId],
  });
  const mileage = await db.execute({
    sql: `SELECT COALESCE(SUM(amount_minor), 0) AS total
            FROM mileage_claims WHERE lpo_id = ? AND org_id = ? AND status = 'APPROVED'`,
    args: [lpoId, orgId],
  });
  const total = Number(woCosts.rows[0]?.total ?? 0) + Number(mileage.rows[0]?.total ?? 0);
  await db.execute({
    sql: `UPDATE lpos SET total_minor = ?, updated_at = ? WHERE id = ? AND org_id = ?`,
    args: [total, new Date().toISOString(), lpoId, orgId],
  });
}

// ---- reads ------------------------------------------------------------------

export interface LpoListRow {
  id: string;
  lpoNo: string;
  contractorName: string;
  baseStationName: string | null;
  status: string;
  totalMinor: number;
  currency: string;
  woCount: number;
  createdAt: string;
}

const LPO_LIST_SELECT = `
  SELECT l.id, l.lpo_no, l.status, l.total_minor, l.currency, l.created_at,
         c.name AS contractor_name, s.name AS base_station_name,
         (SELECT COUNT(*) FROM work_orders wo WHERE wo.lpo_id = l.id) AS wo_count
    FROM lpos l
    JOIN contractors c ON c.id = l.contractor_id
    LEFT JOIN stations s ON s.id = l.base_station_id
   WHERE l.org_id = ?`;

function mapLpoRow(row: Record<string, unknown>): LpoListRow {
  return {
    id: String(row.id),
    lpoNo: String(row.lpo_no),
    contractorName: String(row.contractor_name),
    baseStationName: row.base_station_name == null ? null : String(row.base_station_name),
    status: String(row.status),
    totalMinor: Number(row.total_minor ?? 0),
    currency: String(row.currency),
    woCount: Number(row.wo_count ?? 0),
    createdAt: String(row.created_at),
  };
}

export async function listLpos(db: Client, orgId: string): Promise<LpoListRow[]> {
  const res = await db.execute({
    sql: `${LPO_LIST_SELECT} ORDER BY l.created_at DESC`,
    args: [orgId],
  });
  return res.rows.map((r) => mapLpoRow(r as Record<string, unknown>));
}

export async function listLposForContractor(
  db: Client,
  orgId: string,
  contractorId: string,
): Promise<LpoListRow[]> {
  const res = await db.execute({
    sql: `${LPO_LIST_SELECT} AND l.contractor_id = ? AND l.issued_at IS NOT NULL ORDER BY l.created_at DESC`,
    args: [orgId, contractorId],
  });
  return res.rows.map((r) => mapLpoRow(r as Record<string, unknown>));
}

export interface LpoWorkOrder {
  id: string;
  woNo: string;
  stationName: string;
  status: string;
}

export interface LpoClaim {
  id: string;
  status: string;
  distanceKm: number;
  ratePerKmMinor: number;
  amountMinor: number;
  currency: string;
  baseStationName: string | null;
  referencedStationName: string | null;
}

export interface LpoDetail {
  id: string;
  lpoNo: string;
  status: string;
  contractorId: string;
  contractorName: string;
  baseStationId: string | null;
  baseStationName: string | null;
  totalMinor: number;
  currency: string;
  createdAt: string;
  createdBy: string;
  submittedAt: string | null;
  submittedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  issuedAt: string | null;
  workOrders: LpoWorkOrder[];
  claim: LpoClaim | null;
}

export async function getLpoDetail(
  db: Client,
  orgId: string,
  lpoId: string,
): Promise<LpoDetail | null> {
  const head = await db.execute({
    sql: `SELECT l.id, l.lpo_no, l.status, l.contractor_id, l.base_station_id, l.total_minor,
                 l.currency, l.created_at, l.created_by, l.submitted_at, l.submitted_by,
                 l.approved_at, l.approved_by, l.issued_at,
                 c.name AS contractor_name, s.name AS base_station_name
            FROM lpos l
            JOIN contractors c ON c.id = l.contractor_id
            LEFT JOIN stations s ON s.id = l.base_station_id
           WHERE l.id = ? AND l.org_id = ? LIMIT 1`,
    args: [lpoId, orgId],
  });
  const row = head.rows[0];
  if (!row) return null;

  const wos = await db.execute({
    sql: `SELECT wo.id, wo.wo_no, wo.status, st.name AS station_name
            FROM work_orders wo
            JOIN stations st ON st.id = wo.station_id
           WHERE wo.lpo_id = ? AND wo.org_id = ? AND wo.deleted_at IS NULL
        ORDER BY wo.created_at`,
    args: [lpoId, orgId],
  });

  const claimRes = await db.execute({
    sql: `SELECT m.id, m.status, m.distance_km, m.rate_per_km_minor, m.amount_minor, m.currency,
                 b.name AS base_name, r.name AS ref_name
            FROM mileage_claims m
            LEFT JOIN stations b ON b.id = m.base_station_id
            LEFT JOIN stations r ON r.id = m.referenced_to_station_id
           WHERE m.lpo_id = ? AND m.org_id = ?
        ORDER BY m.created_at DESC LIMIT 1`,
    args: [lpoId, orgId],
  });
  const claimRow = claimRes.rows[0];

  return {
    id: String(row.id),
    lpoNo: String(row.lpo_no),
    status: String(row.status),
    contractorId: String(row.contractor_id),
    contractorName: String(row.contractor_name),
    baseStationId: row.base_station_id == null ? null : String(row.base_station_id),
    baseStationName: row.base_station_name == null ? null : String(row.base_station_name),
    totalMinor: Number(row.total_minor ?? 0),
    currency: String(row.currency),
    createdAt: String(row.created_at),
    createdBy: String(row.created_by),
    submittedAt: row.submitted_at == null ? null : String(row.submitted_at),
    submittedBy: row.submitted_by == null ? null : String(row.submitted_by),
    approvedAt: row.approved_at == null ? null : String(row.approved_at),
    approvedBy: row.approved_by == null ? null : String(row.approved_by),
    issuedAt: row.issued_at == null ? null : String(row.issued_at),
    workOrders: wos.rows.map((w) => ({
      id: String(w.id),
      woNo: String(w.wo_no),
      stationName: String(w.station_name),
      status: String(w.status),
    })),
    claim: claimRow
      ? {
          id: String(claimRow.id),
          status: String(claimRow.status),
          distanceKm: Number(claimRow.distance_km),
          ratePerKmMinor: Number(claimRow.rate_per_km_minor),
          amountMinor: Number(claimRow.amount_minor),
          currency: String(claimRow.currency),
          baseStationName: claimRow.base_name == null ? null : String(claimRow.base_name),
          referencedStationName: claimRow.ref_name == null ? null : String(claimRow.ref_name),
        }
      : null,
  };
}

/** Existing work orders for the LPO's contractor that are not yet in any LPO. */
export async function listAttachableWorkOrders(
  db: Client,
  orgId: string,
  lpoId: string,
): Promise<LpoWorkOrder[]> {
  const lpo = await loadLpo(db, orgId, lpoId);
  if (!lpo) return [];
  const res = await db.execute({
    sql: `SELECT wo.id, wo.wo_no, wo.status, st.name AS station_name
            FROM work_orders wo
            JOIN stations st ON st.id = wo.station_id
           WHERE wo.org_id = ? AND wo.contractor_id = ? AND wo.lpo_id IS NULL
             AND wo.deleted_at IS NULL AND wo.status NOT IN ('CLOSED','CANCELLED')
        ORDER BY wo.created_at DESC LIMIT 100`,
    args: [orgId, lpo.contractorId],
  });
  return res.rows.map((w) => ({
    id: String(w.id),
    woNo: String(w.wo_no),
    stationName: String(w.station_name),
    status: String(w.status),
  }));
}
