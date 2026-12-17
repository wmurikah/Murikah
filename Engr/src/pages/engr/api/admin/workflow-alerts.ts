import type { APIRoute } from 'astro';
import { getDb } from '@engr/db';
import { getEngrEnv } from '@engr/env';
import { requireFreshMfa } from '@engr/auth/sensitiveAction';
import { jsonResponse, readBody, str, wantsJson } from '@engr/workflow/respond';
import { kinds, type Policy } from '@engr/workflow/monitor';
import { savePolicy } from '@engr/workflow/alerts';
import { actorDataScope } from '@engr/auth/dataScope';
export const prerender = false;
export const POST: APIRoute = async ({ locals, request, redirect }) => {
  const actor = locals.engr;
  if (!actor || !actor.perms.includes('slas.manage') || actorDataScope(actor.roles) !== 'org')
    return jsonResponse({ error: 'forbidden' }, 403);
  const gate = requireFreshMfa(request, locals);
  if (gate) return gate;
  const body = await readBody(request);
  const policy: Policy = {
    enabled: str(body.enabled) === 'on',
    escalationHours: Number(body.delay),
    hours: {},
  };
  for (const kind of kinds) if (str(body[kind]).trim()) policy.hours[kind] = Number(body[kind]);
  if (
    (policy.enabled && !Object.keys(policy.hours).length) ||
    [policy.escalationHours, ...Object.values(policy.hours)].some(
      (n) => !Number.isInteger(n) || n < 1 || n > 8760,
    )
  ) {
    return wantsJson(request)
      ? jsonResponse({ error: 'targets' }, 422)
      : redirect('/admin/slas?error=targets#workflow-alerts', 303);
  }
  await savePolicy(await getDb(getEngrEnv(), locals), actor.orgId, actor.userId, policy);
  return wantsJson(request)
    ? jsonResponse({ ok: true }, 200)
    : redirect('/admin/slas?saved=1#workflow-alerts', 303);
};
