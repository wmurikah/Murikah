import type { Client } from '@libsql/client/web';
import { recordNotificationEvent } from './deliveryAudit.ts';

// Verify the exact bytes signed by Resend (Standard Webhooks / Svix v1).
export async function verifiedResend(request: Request, secret: string, now = Date.now()) {
  const id = request.headers.get('svix-id'),
    stamp = request.headers.get('svix-timestamp');
  const signatures = request.headers.get('svix-signature');
  if (
    !id ||
    !stamp ||
    !signatures ||
    !/^\d+$/.test(stamp) ||
    Math.abs(now / 1000 - Number(stamp)) > 300 ||
    !secret.startsWith('whsec_')
  )
    return null;
  const body = await request.text();
  const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      decode(secret.slice(6)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const bytes = new TextEncoder().encode(id + '.' + stamp + '.' + body);
    for (const signature of signatures.split(' ')) {
      if (
        signature.startsWith('v1,') &&
        (await crypto.subtle.verify('HMAC', key, decode(signature.slice(3)), bytes))
      )
        return JSON.parse(body) as { type?: string; data?: { email_id?: string } };
    }
  } catch {
    return null;
  }
  return null;
}

export async function resendReceipt(db: Client, providerId: string, event: string) {
  const delivered = event === 'email.delivered';
  if (!delivered && !['email.bounced', 'email.failed', 'email.suppressed'].includes(event))
    return 'ignored';
  const tx = await db.transaction('write');
  try {
    const { rows } = await tx.execute({
      sql: 'SELECT notification_id,receipt FROM email_delivery WHERE provider_id=? LIMIT 2',
      args: [providerId],
    });
    if (rows.length !== 1 || rows[0].receipt) {
      await tx.rollback();
      return rows.length === 0 ? 'unknown' : 'ignored';
    }
    const id = String(rows[0].notification_id);
    await tx.execute({
      sql: `UPDATE email_delivery SET receipt=?,receipt_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE notification_id=?`,
      args: [event, id],
    });
    // Never resend a multi-recipient message because one address bounced.
    if (!delivered)
      await tx.execute({
        sql: `UPDATE notifications SET status='FAILED',error=? WHERE id=? AND status='SENT'`,
        args: [event, id],
      });
    await recordNotificationEvent(tx, {
      notificationId: id,
      event: delivered ? 'provider_delivered' : 'provider_failed',
      status: delivered ? 'DELIVERED' : 'FAILED',
      reason: event,
    });
    await tx.commit();
    return 'recorded';
  } catch (error) {
    await tx.rollback();
    throw error;
  }
}
