export const prerender = false;

/**
 * Assigned technician accepts or rejects the work order. Gate: workorder.execute
 * plus the ownership rule in the state machine (the
 * acting user must be the assigned technician's portal account).
 */
import type { APIRoute } from 'astro';
import { getEngrEnv } from '@engr/env';
import { getDb } from '@engr/db';
import { applyTransition, WO_ACTION } from '@engr/workflow/workOrderState';
import { jsonResponse, readBody, str, wantsJson, finishTransition } from '@engr/workflow/respond';

export const POST: APIRoute = async ({ request, locals, params }) => {
  const engr = locals.engr;
  if (!engr) return jsonResponse({ error: 'unauthorised' }, 401);
  const id = params.id;
  if (!id) return jsonResponse({ error: 'invalid' }, 400);

  const body = await readBody(request);
  const decision = str(body.decision).toLowerCase();
  if (decision !== 'accept' && decision !== 'reject') return jsonResponse({ error: 'invalid' }, 422);
  const action = decision === 'reject' ? WO_ACTION.technician_reject : WO_ACTION.technician_accept;

  const db = await getDb(getEngrEnv(), locals);
  const result = await applyTransition(
    db,
    { orgId: engr.orgId, userId: engr.userId, perms: engr.perms },
    id,
    action,
    { reason: str(body.reason).trim().slice(0, 500) },
  );
  // Declining removes this technician's access to the detail screen immediately.
  if (result.ok && action === WO_ACTION.technician_reject) {
    return wantsJson(request)
      ? jsonResponse({ ok: true, status: result.status }, 200)
      : new Response(null, { status: 303, headers: { location: '/technician/workorders?declined=1' } });
  }
  return finishTransition(request, result, db, engr.orgId, id, `/technician/workorders/${id}`);
};
