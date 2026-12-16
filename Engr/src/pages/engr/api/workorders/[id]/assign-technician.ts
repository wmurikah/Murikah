export const prerender = false;

/**
 * Contractor assigns a technician from their team. Gate: workorder.assign_technician.
 * The technician must be active and belong
 * to the work order's contractor, so a forged id cannot cross teams.
 */
import type { APIRoute } from 'astro';
import { getEngrEnv } from '@engr/env';
import { getDb } from '@engr/db';
import { applyTransition, WO_ACTION } from '@engr/workflow/workOrderState';
import {
  jsonResponse,
  readBody,
  str,
  wantsJson,
  finishTransition,
} from '@engr/workflow/respond';

export const POST: APIRoute = async ({ request, locals, params }) => {
  const engr = locals.engr;
  if (!engr) return jsonResponse({ error: 'unauthorised' }, 401);
  const id = params.id;
  if (!id) return jsonResponse({ error: 'invalid' }, 400);
  const back = `/contractor/workorders/${encodeURIComponent(id)}`;

  const body = await readBody(request);
  const technicianId = str(body.technician_id).trim();
  const db = await getDb(getEngrEnv(), locals);

  const result = await applyTransition(
    db,
    { orgId: engr.orgId, userId: engr.userId, perms: engr.perms },
    id,
    WO_ACTION.assign_technician,
    { technicianId },
  );
  if (!wantsJson(request)) {
    const query = result.ok ? '' : '?error=' + (result.code === 'invalid' ? 'technician' : result.code);
    return new Response(null, { status: 303, headers: { location: back + query } });
  }
  return finishTransition(request, result, db, engr.orgId, id, back);
};
