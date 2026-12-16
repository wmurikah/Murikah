/**
 * Technician pick list for a contractor, and the contractor a portal user
 * belongs to. Org-scoped.
 */
import type { Client } from '@libsql/client/web';

// Keep the directory, picker and write-time guard in sync. t is a technician.
export const technicianReady = `t.status = 'ACTIVE' AND t.deleted_at IS NULL AND EXISTS (
  SELECT 1 FROM users u
  JOIN user_roles ur ON ur.user_id = u.id
  JOIN roles role ON role.id = ur.role_id AND (role.org_id IS NULL OR role.org_id = u.org_id)
  JOIN role_permissions rp ON rp.role_id = role.id
  JOIN permissions p ON p.id = rp.permission_id
  WHERE u.id = t.portal_user_id AND u.org_id = t.org_id
    AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND role.code = 'TECHNICIAN'
    AND p.key IN ('workorder.view', 'workorder.execute')
  GROUP BY u.id HAVING COUNT(DISTINCT p.key) = 2
)`;

export interface TechnicianOption {
  id: string;
  name: string;
}

export async function listTechniciansForContractor(
  db: Client,
  orgId: string,
  contractorId: string,
): Promise<TechnicianOption[]> {
  const res = await db.execute({
    sql: `SELECT t.id, t.full_name FROM technicians t
           WHERE t.org_id = ? AND t.contractor_id = ? AND ${technicianReady}
        ORDER BY full_name`,
    args: [orgId, contractorId],
  });
  return res.rows.map((r) => ({ id: String(r.id), name: String(r.full_name) }));
}

/** The contractor whose portal account this user is, or null. */
export async function contractorForUser(
  db: Client,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const res = await db.execute({
    sql: `SELECT id FROM contractors WHERE org_id = ? AND portal_user_id = ? AND deleted_at IS NULL LIMIT 1`,
    args: [orgId, userId],
  });
  return res.rows[0] ? String(res.rows[0].id) : null;
}
