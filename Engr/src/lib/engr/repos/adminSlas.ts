/**
 * SLAs admin. Org-scoped reads and writes; every write records an audit_logs
 * row. The name is user-supplied and unique per org, so a clash returns a
 * conflict rather than throwing. An SLA sets response, technician assignment and resolution targets.
 */
import type { Client } from '@libsql/client/web';
import type { SqlExecutor } from '../notify.ts';

const newId = (): string => crypto.randomUUID().replace(/-/g, '');

function isUniqueViolation(err: unknown): boolean {
  const text = String(err instanceof Error ? err.message : err);
  return text.includes('UNIQUE') || text.includes('SQLITE_CONSTRAINT');
}

export type AdminResult =
  | { ok: true; id?: string }
  | { ok: false; code: 'conflict' | 'invalid' | 'not_found'; message: string };

export interface SlaRow {
  assignmentHours: number | null;
  id: string;
  name: string;
  responseHours: number | null;
  resolutionHours: number | null;
  isDefault: boolean;
}

export interface SlaDetail {
  assignmentHours: number | null;
  id: string;
  name: string;
  responseHours: number | null;
  resolutionHours: number | null;
  isDefault: boolean;
}

export interface SlaInput {
  assignmentHours?: number | null;
  name: string;
  responseHours: number | null;
  resolutionHours: number | null;
  isDefault: boolean;
}

// Existing settings hold optional per-SLA assignment targets separately from response times.
export const assignmentKey = 'sla_assignment_hours:';
const target = `(SELECT value_json FROM org_settings os WHERE os.org_id = slas.org_id
  AND os.key = '${assignmentKey}' || slas.id) AS assignment_hours`;

async function saveTarget(tx: SqlExecutor, orgId: string, slaId: string, hours?: number | null) {
  if (hours === undefined) return;
  const key = assignmentKey + slaId;
  if (hours === null) {
    await tx.execute({
      sql: 'DELETE FROM org_settings WHERE org_id = ? AND key = ?',
      args: [orgId, key],
    });
  } else {
    await tx.execute({
      sql: `INSERT INTO org_settings (org_id, key, value_json) VALUES (?, ?, ?)
        ON CONFLICT(org_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      args: [orgId, key, JSON.stringify(hours)],
    });
  }
}

export async function listSlasAdmin(db: Client, orgId: string): Promise<SlaRow[]> {
  const res = await db.execute({
    sql: `SELECT id, name, response_hours, resolution_hours, is_default, ${target}
            FROM slas
           WHERE org_id = ?
        ORDER BY name`,
    args: [orgId],
  });
  return res.rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    assignmentHours: r.assignment_hours == null ? null : Number(r.assignment_hours),
    responseHours: r.response_hours === null ? null : Number(r.response_hours),
    resolutionHours: r.resolution_hours === null ? null : Number(r.resolution_hours),
    isDefault: Number(r.is_default) === 1,
  }));
}

export async function getSla(db: Client, orgId: string, id: string): Promise<SlaDetail | null> {
  const res = await db.execute({
    sql: `SELECT id, name, response_hours, resolution_hours, is_default, ${target}
            FROM slas WHERE id = ? AND org_id = ? LIMIT 1`,
    args: [id, orgId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    assignmentHours: row.assignment_hours == null ? null : Number(row.assignment_hours),
    responseHours: row.response_hours === null ? null : Number(row.response_hours),
    resolutionHours: row.resolution_hours === null ? null : Number(row.resolution_hours),
    isDefault: Number(row.is_default) === 1,
  };
}

function validHours(value: number | null): boolean {
  return value === null || (Number.isFinite(value) && value >= 0);
}

function validate(input: SlaInput): string | null {
  if (
    input.assignmentHours != null &&
    (!Number.isSafeInteger(input.assignmentHours) || input.assignmentHours <= 0)
  )
    return 'Assignment hours must be a positive whole number.';
  if (!input.name) return 'A name is required.';
  if (!validHours(input.responseHours)) return 'Response hours must be zero or more.';
  if (!validHours(input.resolutionHours)) return 'Resolution hours must be zero or more.';
  return null;
}

export async function createSla(
  db: Client,
  ctx: { orgId: string; userId: string },
  input: SlaInput,
): Promise<AdminResult> {
  const invalid = validate(input);
  if (invalid) return { ok: false, code: 'invalid', message: invalid };
  const id = newId();
  const tx = await db.transaction('write');
  try {
    await tx.execute({
      sql: `INSERT INTO slas (id, org_id, name, response_hours, resolution_hours, is_default)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        ctx.orgId,
        input.name,
        input.responseHours,
        input.resolutionHours,
        input.isDefault ? 1 : 0,
      ],
    });
    await saveTarget(tx, ctx.orgId, id, input.assignmentHours);
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'slas.create', 'sla', ?, ?)`,
      args: [
        ctx.orgId,
        ctx.userId,
        id,
        JSON.stringify({
          name: input.name,
          isDefault: input.isDefault,
          assignmentHours: input.assignmentHours,
        }),
      ],
    });
    await tx.commit();
    return { ok: true, id };
  } catch (err) {
    await tx.rollback();
    if (isUniqueViolation(err))
      return { ok: false, code: 'conflict', message: 'That name is already used.' };
    throw err;
  }
}

export async function updateSla(
  db: Client,
  ctx: { orgId: string; userId: string },
  id: string,
  input: SlaInput,
): Promise<AdminResult> {
  const invalid = validate(input);
  if (invalid) return { ok: false, code: 'invalid', message: invalid };
  const tx = await db.transaction('write');
  try {
    const upd = await tx.execute({
      sql: `UPDATE slas
               SET name = ?, response_hours = ?, resolution_hours = ?, is_default = ?
             WHERE id = ? AND org_id = ?`,
      args: [
        input.name,
        input.responseHours,
        input.resolutionHours,
        input.isDefault ? 1 : 0,
        id,
        ctx.orgId,
      ],
    });
    if (upd.rowsAffected === 0) {
      await tx.rollback();
      return { ok: false, code: 'not_found', message: 'That SLA was not found.' };
    }
    await saveTarget(tx, ctx.orgId, id, input.assignmentHours);
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'slas.update', 'sla', ?, ?)`,
      args: [
        ctx.orgId,
        ctx.userId,
        id,
        JSON.stringify({
          name: input.name,
          isDefault: input.isDefault,
          assignmentHours: input.assignmentHours,
        }),
      ],
    });
    await tx.commit();
    return { ok: true, id };
  } catch (err) {
    await tx.rollback();
    if (isUniqueViolation(err))
      return { ok: false, code: 'conflict', message: 'That name is already used.' };
    throw err;
  }
}
