import type { Client, InStatement } from '@libsql/client/web';
import { deliverySchema, deliveryIndex } from './deliverySchema.ts';

// Resend retains keys for 24 hours. Keep a one-hour margin, including for
// workers that die between Resend accepting a POST and Turso committing it.
const horizon = 23 * 3600000;
export const evidence = `EXISTS (SELECT 1 FROM audit_logs a WHERE a.org_id=n.org_id
  AND a.entity_type='notification' AND a.entity_id=n.id
  AND a.action IN ('notification.sent','notification.provider_delivered','notification.provider_failed'))`;

export async function ensureLedger(db: Client) {
  await db.batch([deliverySchema, deliveryIndex], 'write');
}

export async function reconcile(db: Client, now: Date) {
  const cutoff = new Date(+now - horizon).toISOString();
  const grace = new Date(+now - 300000).toISOString();
  // The previous dispatcher claimed scheduled mail by writing SENT before
  // issuing the HTTP request. Only investigate rows without positive evidence.
  // first_submit_at is never moved forward by a retry or a redeployment.
  const result = await db.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO email_delivery(notification_id,first_submit_at)
      SELECT n.id,coalesce(n.sent_at,n.created_at) FROM notifications n
      WHERE n.channel='EMAIL' AND n.template_key LIKE 'scheduled.%'
      AND n.status='SENT' AND coalesce(n.sent_at,n.created_at)<=?
      AND NOT EXISTS (SELECT 1 FROM email_delivery d WHERE d.notification_id=n.id)
      AND NOT ${evidence}`,
        args: [grace],
      },
      {
        sql: `UPDATE email_delivery SET review='Unconfirmed. Check Resend before any retry.',lease=NULL,lease_until=NULL
      WHERE first_submit_at<=? AND accepted_at IS NULL AND review IS NULL
      AND (lease_until IS NULL OR lease_until<=?)
      AND notification_id IN (SELECT id FROM notifications WHERE status IN ('QUEUED','SENT'))`,
        args: [cutoff, now.toISOString()],
      },
      `UPDATE notifications AS n SET status='QUEUED',sent_at=NULL,error='Recovering unconfirmed email with original Resend key'
      WHERE n.status='SENT' AND n.channel='EMAIL' AND n.template_key LIKE 'scheduled.%'
      AND EXISTS(SELECT 1 FROM email_delivery d WHERE d.notification_id=n.id AND d.accepted_at IS NULL
        AND d.first_submit_at IS NOT NULL AND d.review IS NULL AND d.lease IS NULL)
      AND NOT ${evidence}`,
      `UPDATE notifications SET status='FAILED',sent_at=NULL,error='Unconfirmed. Check Resend before any retry.'
      WHERE status IN ('QUEUED','SENT') AND id IN (SELECT notification_id FROM email_delivery WHERE review IS NOT NULL AND accepted_at IS NULL)`,
    ],
    'write',
  );
  return result[2].rowsAffected;
}

export async function claimEmail(db: Client, id: string, now: Date) {
  const lease = crypto.randomUUID();
  const result = await db.execute({
    sql: `INSERT INTO email_delivery(notification_id,lease,lease_until)
    SELECT n.id,?,? FROM notifications n WHERE n.id=? AND n.status='QUEUED'
    AND NOT ${evidence}
    ON CONFLICT(notification_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until
    WHERE accepted_at IS NULL AND review IS NULL AND (lease_until IS NULL OR lease_until<=?)
    AND (first_submit_at IS NULL OR first_submit_at>?)`,
    args: [
      lease,
      new Date(+now + 180000).toISOString(),
      id,
      now.toISOString(),
      new Date(+now - horizon).toISOString(),
    ],
  });
  return result.rowsAffected ? lease : null;
}

export async function startEmail(db: Client, id: string, lease: string, now: Date) {
  const res = await db.execute({
    sql: `UPDATE email_delivery SET first_submit_at=coalesce(first_submit_at,?)
    WHERE notification_id=? AND lease=? AND lease_until>? AND review IS NULL AND accepted_at IS NULL
    AND (first_submit_at IS NULL OR first_submit_at>?)
    AND EXISTS (SELECT 1 FROM notifications WHERE id=? AND status='QUEUED')`,
    args: [
      now.toISOString(),
      id,
      lease,
      now.toISOString(),
      new Date(+now - horizon).toISOString(),
      id,
    ],
  });
  return res.rowsAffected === 1;
}

export async function finishEmail(
  db: Client,
  id: string,
  lease: string,
  now: Date,
  status: 'SENT' | 'FAILED' | 'QUEUED' | 'READ',
  reason: string | null,
  providerId?: string,
  review = false,
  copies: string[] = [],
) {
  const accepted = status === 'SENT' ? now.toISOString() : null;
  const statements: InStatement[] = [
    {
      sql: `UPDATE notifications SET status=?,sent_at=?,error=? WHERE id=? AND status='QUEUED'
      AND EXISTS (SELECT 1 FROM email_delivery WHERE notification_id=? AND lease=?)`,
      args: [status, accepted, reason, id, id, lease],
    },
    {
      sql: `UPDATE email_delivery SET accepted_at=?,provider_id=?,review=?,lease=NULL,lease_until=?
      WHERE notification_id=? AND lease=?`,
      args: [
        accepted,
        providerId ?? null,
        review ? reason : null,
        status === 'QUEUED' ? new Date(+now + 60000).toISOString() : null,
        id,
        lease,
      ],
    },
  ];
  // Retire legacy follow-up rows only after the same addresses were actually
  // included on an accepted message for this exact work order and reminder.
  if (accepted && copies.length)
    statements.push({
      sql: `UPDATE notifications AS c SET status='READ',error='Included in accepted email CC'
    WHERE c.status='QUEUED' AND c.channel='EMAIL' AND c.template_key='scheduled.copy'
    AND NOT EXISTS(SELECT 1 FROM email_delivery d WHERE d.notification_id=c.id AND d.lease IS NOT NULL)
    AND EXISTS (SELECT 1 FROM notifications n JOIN email_delivery l ON l.notification_id=n.id
      JOIN users u ON u.org_id=n.org_id AND u.id=c.recipient_user_id
      WHERE n.id=? AND n.org_id=c.org_id AND n.entity_id=c.entity_id AND n.body=c.body
      AND l.accepted_at=? AND lower(trim(u.email)) IN (SELECT value FROM json_each(?)))`,
      args: [id, accepted, JSON.stringify(copies)],
    });
  const [r] = await db.batch(statements, 'write');
  return r.rowsAffected === 1;
}
