import type { Client } from '@libsql/client/web';
import { actorDataScope } from '../auth/dataScope.ts';
import { enqueue, type SqlExecutor } from '../notify.ts';

type Actor = { orgId: string; userId: string; roles: readonly string[]; perms: readonly string[] };
export function mayRemind(actor: Actor) {
  return (
    actorDataScope(actor.roles) === 'org' &&
    actor.perms.includes('workorder.view') &&
    actor.perms.includes('workorder.assign')
  );
}

export async function reminderState(db: SqlExecutor, actor: Actor, id: string, now = Date.now()) {
  if (!mayRemind(actor)) return { code: 'forbidden' } as const;
  const row = (
    await db.execute({
      sql: `SELECT wo.wo_no, wo.contractor_id, c.name, wo.status,
      (SELECT COUNT(DISTINCT p.key) FROM users u
        JOIN user_roles ur ON ur.user_id = u.id
        JOIN roles r ON r.id = ur.role_id AND (r.org_id IS NULL OR r.org_id = u.org_id)
        JOIN role_permissions rp ON rp.role_id = r.id
        JOIN permissions p ON p.id = rp.permission_id
        WHERE u.id = c.portal_user_id AND u.org_id = wo.org_id AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
          AND p.key IN ('workorder.view','workorder.assign_technician')) AS access_count,
      (SELECT MAX(a.created_at) FROM audit_logs a WHERE a.org_id = wo.org_id
        AND a.entity_id = wo.id AND a.entity_type = 'work_order' AND a.action = 'workorder.assignment_reminder') AS last_at
      FROM work_orders wo LEFT JOIN contractors c ON c.org_id = wo.org_id AND c.id = wo.contractor_id
        AND c.deleted_at IS NULL AND c.status = 'ACTIVE'
      WHERE wo.org_id = ? AND wo.id = ? AND wo.deleted_at IS NULL AND wo.technician_id IS NULL`,
      args: [actor.orgId, id],
    })
  ).rows[0];
  if (!row || row.status !== 'CONTRACTOR_ACCEPTED') return { code: 'conflict' } as const;
  if (Number(row.access_count) !== 2) return { code: 'blocked' } as const;
  const retry = Date.parse(String(row.last_at)) + 3600000;
  if (retry > now) return { code: 'recent', retry: new Date(retry).toISOString() } as const;
  return {
    code: 'ready',
    recipient: String(row.contractor_id),
    name: String(row.name),
    number: String(row.wo_no),
  } as const;
}

export async function remindContractor(db: Client, actor: Actor, id: string, recipient: string) {
  if (!mayRemind(actor)) return 'forbidden';
  const tx = await db.transaction('write');
  try {
    const state = await reminderState(tx, actor, id);
    if (state.code !== 'ready' || recipient !== state.recipient) {
      await tx.rollback();
      return state.code === 'ready' ? 'conflict' : state.code;
    }
    await enqueue(tx, actor.orgId, {
      recipientType: 'contractor',
      recipientId: state.recipient,
      templateKey: 'workorder.assignment_reminder',
      entityType: 'work_order',
      entityId: id,
      subject: `Assign a technician for ${state.number}`,
      body: `Work order ${state.number} is awaiting a technician. Open the contractor inbox and choose Assign technician.`,
    });
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
        VALUES (?, ?, 'workorder.assignment_reminder', 'work_order', ?, ?)`,
      args: [actor.orgId, actor.userId, id, JSON.stringify({ contractorId: state.recipient })],
    });
    await tx.commit();
    return 'queued';
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}
