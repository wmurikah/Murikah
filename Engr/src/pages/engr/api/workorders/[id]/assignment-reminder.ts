export const prerender = false;

import type { APIRoute } from 'astro';
import { getDb } from '@engr/db';
import { getEngrEnv } from '@engr/env';
import { mayRemind, remindContractor } from '@engr/workflow/assignmentReminder';
import { jsonResponse, readBody, str, wantsJson } from '@engr/workflow/respond';

export const POST: APIRoute = async ({ request, locals, params }) => {
  const actor = locals.engr;
  if (!actor) return jsonResponse({ error: 'unauthorised' }, 401);
  if (!mayRemind(actor)) return jsonResponse({ error: 'forbidden' }, 403);
  const id = params.id;
  if (!id) return jsonResponse({ error: 'invalid' }, 400);
  const recipient = str((await readBody(request)).contractor_id);
  const code = await remindContractor(await getDb(getEngrEnv(), locals), actor, id, recipient);
  if (wantsJson(request)) {
    return code === 'queued'
      ? jsonResponse({ ok: true }, 202)
      : jsonResponse({ error: code }, code === 'recent' ? 429 : code === 'forbidden' ? 403 : 409);
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: `/workorders/${encodeURIComponent(id)}?reminder=${code}`,
    },
  });
};
