export const prerender = false;

import { verifiedResend, resendReceipt } from '@engr/notify/resendReceipt';
import type { APIRoute } from 'astro';
import { getEngrEnv } from '@engr/env';
import { getDeliveryEnv } from '@engr/notify/env';
import { getDb } from '@engr/db';
import { applyDeliveryReceipt } from '@engr/repos/notifications';
import { jsonResponse, readBody, str } from '@engr/workflow/respond';

interface Receipt {
  reference: string;
  delivered: boolean;
  reason: string | null;
}

// Map a provider payload to a normalised receipt. Unknown providers fall back to
// a generic { reference, delivered } shape.
function parseReceipt(provider: string, body: Record<string, unknown>): Receipt | null {
  const reference = str(body.reference).trim();
  if (provider === 'africastalking') {
    const status = str(body.status).trim().toLowerCase();
    if (!reference) return null;
    return {
      reference,
      delivered: status === 'success' || status === 'delivered',
      reason: str(body.status) || null,
    };
  }
  if (!reference) return null;
  return {
    reference,
    delivered: body.delivered === true || str(body.delivered) === 'true',
    reason: str(body.reason) || null,
  };
}

export const POST: APIRoute = async ({ request, params }) => {
  const delivery = getDeliveryEnv();
  const provider = str(params.provider).trim();
  if (provider === 'resend') {
    if (!delivery.resendSecret)
      return jsonResponse({ error: 'Resend signing secret required' }, 503);
    const payload = await verifiedResend(request, delivery.resendSecret);
    if (!payload) return jsonResponse({ error: 'Invalid signature' }, 401);
    if (!payload.data?.email_id || typeof payload.data.email_id !== 'string')
      return jsonResponse({ ignored: true }, 200);
    const result = await resendReceipt(
      await getDb(getEngrEnv()),
      payload.data.email_id,
      payload.type ?? '',
    );
    // Let Resend retry a receipt that raced the provider acknowledgement.
    return jsonResponse({ result }, result === 'unknown' ? 503 : 200);
  }
  if (!delivery.webhookSecret) {
    return jsonResponse({ error: 'webhook not configured' }, 503);
  }
  const provided =
    request.headers.get('x-webhook-secret') ??
    new URL(request.url).searchParams.get('secret') ??
    '';
  if (provided !== delivery.webhookSecret) {
    return jsonResponse({ error: 'unauthorised' }, 401);
  }

  const body = await readBody(request);
  const receipt = parseReceipt(provider, body);
  if (!receipt) {
    // Acknowledge so the provider does not retry a payload we cannot map.
    return jsonResponse({ ok: false, reason: 'no reference' }, 200);
  }

  const db = await getDb(getEngrEnv());
  const updated = await applyDeliveryReceipt(
    db,
    receipt.reference,
    receipt.delivered,
    receipt.reason,
  );
  return jsonResponse({ ok: true, updated }, 200);
};
