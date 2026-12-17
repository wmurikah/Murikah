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
  if (!actor) return jsonResponse({ error: 'unauthorised' }, 401);
  const id = params.id;
  if (
    !id ||
    actorDataScope(actor.roles) !== 'org' ||
    !actor.perms.includes('rfq.view') ||
    !actor.perms.includes('rfq.release')
  )
    return jsonResponse({ error: 'forbidden' }, 403);
  const gate = requireFreshMfa(request, locals);
  if (gate) return gate;
  const { orgId, userId } = actor;
  const contractor = str((await readBody(request)).contractor_id);
  const db = await getDb(getEngrEnv(), locals);
  const tx = await db.transaction('write');
  const back = '/rfqs/' + id;
  try {
    const row = (
      await tx.execute({
        sql: `SELECT r.rfq_no, c.status,c.deleted_at,
 EXISTS(SELECT 1 FROM notifications n WHERE n.org_id=i.org_id AND n.entity_id=r.id AND n.entity_type='rfq'
 AND n.recipient_contractor_id=c.id AND n.template_key IN ('rfq.reminder','workflow.reminder') AND julianday(n.created_at)>julianday('now','-1 hour')) recent
 FROM rfq_invitations i JOIN rfqs r ON i.org_id=r.org_id AND i.rfq_id=r.id
 JOIN contractors c ON c.org_id=i.org_id AND c.id=i.contractor_id
 WHERE r.id=? AND r.org_id=? AND c.id=? AND r.status='OPEN' AND r.released_at IS NOT NULL
 AND i.status IN ('INVITED','VIEWED') AND NOT EXISTS(SELECT 1 FROM quotes q
 WHERE q.org_id=r.org_id AND q.rfq_id=r.id AND q.contractor_id=c.id AND q.status IN ('SELECTED','SUBMITTED'))`,
        args: [id, orgId, contractor],
      })
    ).rows[0];
    const error = !row
      ? 'responded'
      : row.status !== 'ACTIVE' || row.deleted_at
        ? 'blocked'
        : row.recent
          ? 'recent'
          : null;
    if (error) {
      await tx.rollback();
      return wantsJson(request)
        ? jsonResponse({ error }, 409)
        : redirectResponse(request, back, 'error=' + error);
    }
    await enqueue(tx, orgId, {
      recipientType: 'contractor',
      recipientId: contractor,
      templateKey: 'rfq.reminder',
      entityType: 'rfq',
      entityId: id,
      subject: 'Quotation reminder · ' + row.rfq_no,
      body: 'Please open your RFQ invitations and submit a quotation or decline the invitation.',
    });
    await tx.execute({
      sql: "INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id,after_json) VALUES (?,?,'rfq.reminder','rfq',?,?)",
      args: [orgId, userId, id, JSON.stringify({ contractor })],
    });
    await tx.commit();
    return wantsJson(request)
      ? jsonResponse({ ok: true }, 200)
      : redirectResponse(request, back, 'reminded=1');
  } catch (e) {
    await tx.rollback();
    throw e;
  }
};
