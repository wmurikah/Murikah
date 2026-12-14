export const prerender = false;

import type { APIRoute } from 'astro';
import { getEngrEnv } from '@engr/env';
import { getDb } from '@engr/db';
import { actorDataScope } from '@engr/auth/dataScope';
import { getWorkOrderForActor } from '@engr/repos/workOrders';
import { exceedsUploadLimit, canUploadJobCard, insertUpload, parseUpload } from '@engr/repos/attachments';
import { jsonResponse, readBody, wantsJson } from '@engr/workflow/respond';

export const POST: APIRoute = async ({ request, params, locals, redirect }) => {
  const actor = locals.engr;
  if (!actor) return jsonResponse({ error: 'unauthorised' }, 401);
  const id = params.id;
  if (!id) return jsonResponse({ error: 'invalid' }, 400);
  const scope = actorDataScope(actor.roles);
  const base = scope === 'contractor' || scope === 'technician' ? '/' + scope : '';
  const path = base + '/workorders/' + encodeURIComponent(id);
  const fail = (error: string, status: number) =>
    wantsJson(request) ? jsonResponse({ error }, status) : redirect(path + '?error=' + error, 303);

  if (
    !actor.perms.includes('jobcard.view') ||
    !actor.perms.includes('workorder.view') ||
    !(actor.perms.includes('workorder.accept') || actor.perms.includes('jobcard.submit'))
  ) {
    return fail('forbidden', 403);
  }
  if (exceedsUploadLimit(request)) return fail('attachment', 413);
  const upload = await parseUpload((await readBody(request)).job_card_file);
  if (!upload) return fail('attachment', 422);

  const db = await getDb(getEngrEnv(), locals);
  const tx = await db.transaction('write');
  try {
    const wo = await getWorkOrderForActor(tx, actor.orgId, id, scope, actor.userId);
    if (!wo || !canUploadJobCard(wo, actor)) {
      await tx.rollback();
      return fail(wo ? 'forbidden' : 'not_found', wo ? 403 : 404);
    }
    await tx.execute(insertUpload(actor.orgId, actor.userId, 'work_order_job_card', id, upload));
    await tx.execute({
      sql: "INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json) VALUES (?, ?, 'jobcard.upload', 'work_order', ?, ?)",
      args: [
        actor.orgId,
        actor.userId,
        id,
        JSON.stringify({ fileName: upload.name, bytes: upload.data.byteLength }),
      ],
    });
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  }
  return wantsJson(request)
    ? jsonResponse({ ok: true }, 201)
    : redirect(path + '#job-card-files', 303);
};
