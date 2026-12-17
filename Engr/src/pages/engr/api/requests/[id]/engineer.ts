import type { APIRoute } from 'astro';
import { getDb } from '@engr/db';
import { getEngrEnv } from '@engr/env';
import { actorDataScope } from '@engr/auth/dataScope';
import { requireFreshMfa } from '@engr/auth/sensitiveAction';
import { enqueue } from '@engr/notify';
import { jsonResponse, readBody, str, redirectResponse, wantsJson } from '@engr/workflow/respond';
export const prerender = false;

export const POST: APIRoute = async ({ locals, params, request }) => {
  const actor = locals.engr;
  const id = params.id;
  if (!actor || !id) return jsonResponse({ error: 'unauthorised' }, 401);
  if (
    actorDataScope(actor.roles) !== 'org' ||
    !actor.perms.includes('requests.view') ||
    !actor.perms.includes('engineer_assignments.manage')
  )
    return jsonResponse({ error: 'forbidden' }, 403);
  const gate = requireFreshMfa(request, locals);
  if (gate) return gate;
  const target = str((await readBody(request)).engineer_id);
  const db = await getDb(getEngrEnv(), locals);
  const tx = await db.transaction('write');
  const back = '/requests/' + id;
  try {
    const row = (
      await tx.execute({
        sql: `UPDATE service_requests SET assigned_engineer_id=?,updated_at=?
 WHERE org_id=? AND id=? AND deleted_at IS NULL AND assigned_engineer_id IS NULL AND status IN ('OPEN','ACCEPTED')
 AND EXISTS(SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
 WHERE u.id=? AND u.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL
 AND (r.org_id IS NULL OR r.org_id=u.org_id) AND r.code IN ('ENGINEER','ENGINEERING_MANAGER'))
 RETURNING request_no`,
        args: [target, new Date().toISOString(), actor.orgId, id, target, actor.orgId],
      })
    ).rows[0];
    if (!row) {
      await tx.rollback();
      return wantsJson(request)
        ? jsonResponse({ error: 'routing' }, 409)
        : redirectResponse(request, back, 'error=routing');
    }
    await tx.execute({
      sql: "INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id,after_json) VALUES (?,?,'requests.route','service_request',?,?)",
      args: [actor.orgId, actor.userId, id, JSON.stringify({ engineer: target })],
    });
    await enqueue(tx, actor.orgId, {
      recipientType: 'user',
      recipientId: target,
      templateKey: 'requests.routed',
      entityType: 'service_request',
      entityId: id,
      subject: 'Request ' + row.request_no + ' assigned',
      body: 'Review this request in your engineering queue.',
    });
    await tx.commit();
    return wantsJson(request)
      ? jsonResponse({ ok: true }, 200)
      : redirectResponse(request, back, 'assigned=1');
  } catch (e) {
    await tx.rollback();
    throw e;
  }
};
