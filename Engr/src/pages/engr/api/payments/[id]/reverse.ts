export const prerender = false;

import type { APIRoute } from 'astro';
import { requireFreshMfa } from '@engr/auth/sensitiveAction';
import { getEngrEnv } from '@engr/env';
import { getDb } from '@engr/db';
import { getReversalReview, reversePayment } from '@engr/repos/payments';
import { jsonResponse, wantsJson, readBody, statusForCode } from '@engr/workflow/respond';

function allowed(perms: readonly string[]) {
  return (
    perms.includes('payment.reverse') &&
    (perms.includes('payment.view') || perms.includes('payment.record'))
  );
}

/** JSON clients review the same snapshot as the payment confirmation page. */
export const GET: APIRoute = async ({ request, locals, params }) => {
  const engr = locals.engr;
  if (!engr) return jsonResponse({ error: 'unauthorised' }, 401);
  if (!allowed(engr.perms)) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }
  const mfaGate = requireFreshMfa(request, locals);
  if (mfaGate) return mfaGate;
  const db = await getDb(getEngrEnv(), locals);
  const review = await getReversalReview(db, engr.orgId, params.id!);
  if (!review) return jsonResponse({ error: 'not_found' }, 404);
  if (review.status === 'REVERSED') return jsonResponse({ error: 'conflict' }, 409);
  const response = jsonResponse({ review }, 200);
  response.headers.set('cache-control', 'private, no-store');
  return response;
};

export const POST: APIRoute = async ({ request, locals, params, redirect }) => {
  const engr = locals.engr;
  if (!engr) return jsonResponse({ error: 'unauthorised' }, 401);
  const mfaGate = requireFreshMfa(request, locals);
  if (mfaGate) return mfaGate;
  const id = params.id;
  if (!id) return jsonResponse({ error: 'invalid' }, 400);
  const back = `/payments/${encodeURIComponent(id)}/reverse`;
  if (!allowed(engr.perms)) {
    return wantsJson(request) ? jsonResponse({ error: 'forbidden' }, 403) : redirect(back, 303);
  }
  const db = await getDb(getEngrEnv(), locals);
  const result = await reversePayment(
    db,
    { orgId: engr.orgId, userId: engr.userId },
    id,
    (await readBody(request)) ?? {},
  );
  if (result.ok) {
    return wantsJson(request)
      ? jsonResponse({ ok: true }, 200)
      : redirect('/payments?reversed=1', 303);
  }
  return wantsJson(request)
    ? jsonResponse(
        { ok: false, error: result.code, message: result.message },
        statusForCode(result.code),
      )
    : redirect(`${back}?error=${result.code}`, 303);
};
