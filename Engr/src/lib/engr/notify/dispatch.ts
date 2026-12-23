import { prepareEmail } from './prepareEmail.ts';
import { ensureLedger, reconcile, claimEmail, startEmail, finishEmail } from './delivery.ts';
// EMAIL stays queued under a short lease through validation and submission.
// SMS and in-app keep their existing claim and metering rules.
import type { Client } from '@libsql/client/web';
import type { Clock } from '../time';
import { eatMinutesOfDay, eatYearMonth } from '../time.ts';
import type { DeliveryEnv } from './env';
import { deliveryReadiness } from './readiness.ts';
import { channelFor } from './channels/registry.ts';
import type { DeliveryRecipient, OutboundNotification } from './channels/types';
import { recordNotificationEvent, type NotificationAuditEvent } from './deliveryAudit.ts';
import {
  authMessageForDelivery,
  authMessageKeyReady,
  authMessageTemplate,
  redactAuthMessage,
  scrubInactiveAuthMessages,
  scrubLegacyAuthMessages,
} from '../auth/notificationMessages.ts';

export interface DispatchOptions {
  limit: number;
  externalLimit?: number;
  /** Optional immediate drain for a newly queued authentication email. */
  notificationId?: string;
}

export interface DispatchSummary {
  scanned: number;
  sent: number;
  failed: number;
  held: number;
  skipped: number;
  recovered: number;
}

interface OrgPolicy {
  quietStart: number | null; // minutes since EAT midnight
  quietEnd: number | null;
  smsCap: number | null;
  smsUsage: number;
}

function parseHhmm(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function inQuietHours(nowMin: number, start: number | null, end: number | null): boolean {
  if (start == null || end == null || start === end) return false;
  if (start < end) return nowMin >= start && nowMin < end;
  // Overnight window, for example 21:00 to 06:00.
  return nowMin >= start || nowMin < end;
}

async function resolveRecipient(
  db: Client,
  orgId: string,
  row: Record<string, unknown>,
): Promise<DeliveryRecipient | null> {
  if (row.recipient_user_id != null) {
    const res = await db.execute({
      sql: `SELECT full_name AS name, phone, email FROM users WHERE id = ? AND org_id = ? LIMIT 1`,
      args: [String(row.recipient_user_id), orgId],
    });
    const r = res.rows[0];
    return r
      ? {
          name: r.name == null ? null : String(r.name),
          phone: r.phone == null ? null : String(r.phone),
          email: r.email == null ? null : String(r.email),
        }
      : null;
  }
  if (row.recipient_contractor_id != null) {
    const res = await db.execute({
      sql: `SELECT v.name, v.phone, coalesce(nullif(trim(v.email),''),u.email) email
              FROM contractors v LEFT JOIN users u ON u.org_id=v.org_id AND u.id=v.portal_user_id AND u.status='ACTIVE' AND u.deleted_at IS NULL
             WHERE v.id=? AND v.org_id=? LIMIT 1`,
      args: [String(row.recipient_contractor_id), orgId],
    });
    const r = res.rows[0];
    return r
      ? {
          name: r.name == null ? null : String(r.name),
          phone: r.phone == null ? null : String(r.phone),
          email: r.email == null ? null : String(r.email),
        }
      : null;
  }
  if (row.recipient_technician_id != null) {
    const res = await db.execute({
      sql: `SELECT v.full_name AS name, v.phone, coalesce(nullif(trim(v.email),''),u.email) email
              FROM technicians v LEFT JOIN users u ON u.org_id=v.org_id AND u.id=v.portal_user_id AND u.status='ACTIVE' AND u.deleted_at IS NULL
             WHERE v.id=? AND v.org_id=? LIMIT 1`,
      args: [String(row.recipient_technician_id), orgId],
    });
    const r = res.rows[0];
    return r
      ? {
          name: r.name == null ? null : String(r.name),
          phone: r.phone == null ? null : String(r.phone),
          email: r.email == null ? null : String(r.email),
        }
      : null;
  }
  return null;
}

export async function runDispatch(
  db: Client,
  env: DeliveryEnv,
  clock: Clock,
  options: DispatchOptions,
): Promise<DispatchSummary> {
  let remaining = options.externalLimit;
  const now = clock.now();
  const nowIso = now.toISOString();
  const nowMin = eatMinutesOfDay(now);
  const usageKey = `sms_usage_${eatYearMonth(now)}`;
  const summary: DispatchSummary = {
    scanned: 0,
    sent: 0,
    failed: 0,
    held: 0,
    skipped: 0,
    recovered: 0,
  };
  await ensureLedger(db);
  const policies = new Map<string, OrgPolicy>();

  // Repair rows consumed by the former dry-run behavior. Once requeued, the
  // normal fail-closed path below holds them until delivery is configured.
  const recovered = await db.execute({
    sql: `UPDATE notifications
             SET status = 'QUEUED', sent_at = NULL, error = NULL
           WHERE status = 'SENT' AND error LIKE '%dry-run: non-production, not sent%'`,
    args: [],
  });
  summary.recovered = recovered.rowsAffected;
  const readiness = deliveryReadiness(env);
  if (readiness.email.ready && !options.notificationId)
    summary.recovered += await reconcile(db, now);

  // Old plaintext links must never be sent by this Worker. Revoke and redact
  // them before selecting any rows, even if email delivery is disabled. Remove
  // encrypted payloads as soon as their token is expired, used or superseded.
  await scrubLegacyAuthMessages(db, now);
  await scrubInactiveAuthMessages(db, now);

  // Do not repeatedly claim rows for unavailable external channels. Filtering
  // here also prevents a large held backlog from starving deliverable in-app
  // notifications behind the batch limit. Adapters retain their own deferred
  // guard as defence in depth.
  const unavailable = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM notifications
           WHERE status = 'QUEUED'
             AND ((channel = 'EMAIL' AND ? = 0) OR (channel = 'SMS' AND ? = 0))
             ${options.notificationId ? 'AND id = ?' : ''}`,
    args: [
      readiness.email.ready ? 1 : 0,
      readiness.sms.ready ? 1 : 0,
      ...(options.notificationId ? [options.notificationId] : []),
    ],
  });
  summary.held += Number(unavailable.rows[0]?.n ?? 0);

  async function policyFor(orgId: string): Promise<OrgPolicy> {
    const cached = policies.get(orgId);
    if (cached) return cached;
    const res = await db.execute({
      sql: `SELECT key, value_json FROM org_settings
             WHERE org_id = ? AND key IN ('quiet_hours', 'sms_monthly_cap', ?)`,
      args: [orgId, usageKey],
    });
    let quietStart: number | null = null;
    let quietEnd: number | null = null;
    let smsCap: number | null = null;
    let smsUsage = 0;
    for (const row of res.rows) {
      const key = String(row.key);
      const raw = typeof row.value_json === 'string' ? row.value_json : '';
      try {
        const parsed: unknown = JSON.parse(raw);
        if (key === 'quiet_hours' && parsed && typeof parsed === 'object') {
          const obj = parsed as { start?: unknown; end?: unknown };
          quietStart = parseHhmm(obj.start);
          quietEnd = parseHhmm(obj.end);
        } else if (key === 'sms_monthly_cap' && typeof parsed === 'number') {
          smsCap = parsed;
        } else if (key === usageKey && typeof parsed === 'number') {
          smsUsage = parsed;
        }
      } catch {
        // Malformed setting: leave the default.
      }
    }
    const policy: OrgPolicy = { quietStart, quietEnd, smsCap, smsUsage };
    policies.set(orgId, policy);
    return policy;
  }

  async function bumpSmsUsage(orgId: string, policy: OrgPolicy): Promise<void> {
    policy.smsUsage += 1;
    await db.execute({
      sql: `INSERT INTO org_settings (org_id, key, value_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(org_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      args: [orgId, usageKey, JSON.stringify(policy.smsUsage), nowIso],
    });
  }

  if (remaining !== undefined && !options.notificationId) {
    const inApp = await db.execute({
      sql: `UPDATE notifications SET status='SENT',sent_at=?
     WHERE status='QUEUED' AND channel='IN_APP'`,
      args: [nowIso],
    });
    summary.sent += inApp.rowsAffected;
    summary.scanned += inApp.rowsAffected;
  }
  const batch = await db.execute({
    sql: `SELECT id, org_id, channel, subject, body, template_key, entity_type, entity_id,
                 recipient_user_id, recipient_contractor_id, recipient_technician_id
            FROM notifications n
           WHERE status = 'QUEUED'
             AND NOT EXISTS (SELECT 1 FROM email_delivery d WHERE d.notification_id=n.id
               AND (d.lease_until>? OR d.accepted_at IS NOT NULL OR d.review IS NOT NULL))
             AND NOT (channel='EMAIL' AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.org_id=n.org_id
               AND a.entity_type='notification' AND a.entity_id=n.id AND a.action IN
               ('notification.sent','notification.provider_delivered','notification.provider_failed')))
             AND (channel = 'IN_APP'
                  OR (channel = 'EMAIL' AND ? = 1)
                  OR (channel = 'SMS' AND ? = 1))
             ${options.notificationId ? 'AND id = ?' : ''}
        ORDER BY CASE
          WHEN template_key IN ('auth.password.reset','auth.invitation') THEN 0
          WHEN error IS NOT NULL AND error NOT LIKE 'Recovering unconfirmed%' THEN 5
          WHEN template_key IN ('scheduled.daily','scheduled.weekly') THEN 1
          WHEN template_key='scheduled.escalation' THEN 2
          WHEN template_key='scheduled.copy' THEN 4
          ELSE 3 END,created_at ASC,n.rowid
           LIMIT ?`,
    args: [
      nowIso,
      readiness.email.ready ? 1 : 0,
      readiness.sms.ready ? 1 : 0,
      ...(options.notificationId ? [options.notificationId] : []),
      Math.max(1, Math.min(options.limit, 500)),
    ],
  });

  for (const raw of batch.rows) {
    const row = raw as Record<string, unknown>;
    if (remaining !== undefined && remaining <= 0) break;
    summary.scanned += 1;
    const id = String(row.id);
    const orgId = String(row.org_id);
    const channel = String(row.channel);
    const auditDelivery = async (
      event: NotificationAuditEvent,
      status: 'SENT' | 'FAILED' | 'QUEUED',
      reason?: string | null,
    ) => {
      try {
        await recordNotificationEvent(db, { notificationId: id, orgId, event, status, reason });
      } catch (error) {
        // Do not retry a message already accepted by its delivery provider.
        console.error('[engr.delivery.audit] event could not be recorded', id, event, error);
      }
    };
    const authTemplate = authMessageTemplate(row.template_key);
    if (authTemplate && !authMessageKeyReady(env.authMessageKey)) {
      summary.held += 1;
      continue; // Keep the encrypted message queued; never send without its key.
    }
    const policy = await policyFor(orgId);

    // Quiet hours apply to ordinary alerts. Authentication links are
    // time-limited account-access messages: a one-hour reset must not expire
    // during an organisation's notification quiet hours.
    if (
      (channel === 'SMS' || channel === 'EMAIL') &&
      !(channel === 'EMAIL' && authTemplate) &&
      inQuietHours(nowMin, policy.quietStart, policy.quietEnd)
    ) {
      summary.held += 1;
      continue;
    }

    if (channel !== 'IN_APP' && remaining !== undefined) {
      remaining--;
    }
    // SMS cap fallback must not send a second copy of the same email.
    if (
      channel === 'SMS' &&
      policy.smsCap != null &&
      policy.smsUsage >= policy.smsCap &&
      row.template_key
    ) {
      const twin = await db.execute({
        sql: `SELECT 1 FROM notifications n JOIN notifications s ON s.id=?
        WHERE n.org_id=s.org_id AND n.channel='EMAIL' AND n.template_key=s.template_key
        AND n.entity_type IS s.entity_type AND n.entity_id IS s.entity_id
        AND n.recipient_user_id IS s.recipient_user_id AND n.recipient_contractor_id IS s.recipient_contractor_id
        AND n.recipient_technician_id IS s.recipient_technician_id AND n.body IS s.body
        AND abs(julianday(n.created_at)-julianday(s.created_at))<60.0/86400 LIMIT 1`,
        args: [id],
      });
      if (twin.rows.length) {
        await db.execute({
          sql: `UPDATE notifications SET status='READ',error='SMS cap reached. Email already queued separately.' WHERE id=? AND status='QUEUED'`,
          args: [id],
        });
        summary.skipped++;
        continue;
      }
    }
    const email =
      channel === 'EMAIL' ||
      (channel === 'SMS' && policy.smsCap != null && policy.smsUsage >= policy.smsCap);
    const lease = email ? await claimEmail(db, id, clock.now()) : null;
    if (
      email
        ? !lease
        : !(
            await db.execute({
              sql: `UPDATE notifications SET status='SENT',sent_at=? WHERE id=? AND status='QUEUED'`,
              args: [nowIso, id],
            })
          ).rowsAffected
    ) {
      summary.skipped++;
      continue;
    }
    const finish = async (
      status: 'SENT' | 'FAILED' | 'QUEUED' | 'READ',
      reason: string | null,
      providerId?: string,
      review = false,
      copies: string[] = [],
    ) => {
      if (lease)
        return finishEmail(db, id, lease, clock.now(), status, reason, providerId, review, copies);
      const res = await db.execute({
        sql: `UPDATE notifications SET status=?,error=?,sent_at=? WHERE id=? AND status='SENT'`,
        args: [status, reason, status === 'SENT' ? nowIso : null, id],
      });
      return !!res.rowsAffected;
    };
    const recipient = await resolveRecipient(db, orgId, row);
    if (!recipient) {
      summary.failed += 1;
      await finish('FAILED', 'recipient not found');
      await auditDelivery('failed', 'FAILED', 'recipient not found');
      continue;
    }

    let body = row.body == null ? null : String(row.body);
    if (authTemplate) {
      const userId = row.recipient_user_id == null ? '' : String(row.recipient_user_id);
      const clear = userId
        ? await authMessageForDelivery(
            db,
            body,
            { id, orgId, userId, templateKey: authTemplate },
            env.authMessageKey!,
            clock.now(),
          )
        : null;
      if (clear === null) {
        summary.failed += 1;
        await finish('FAILED', 'Authentication link could not be verified; request a new one.');
        await redactAuthMessage(db, id);
        await auditDelivery(
          'failed',
          'FAILED',
          'Authentication link could not be verified; request a new one.',
        );
        continue;
      }
      body = clear;
    }

    const notification: OutboundNotification = {
      id,
      orgId,
      channel,
      subject: row.subject == null ? null : String(row.subject),
      body,
      templateKey: row.template_key == null ? null : String(row.template_key),
      entityType: row.entity_type == null ? null : String(row.entity_type),
      entityId: row.entity_id == null ? null : String(row.entity_id),
    };

    // SMS metering: over the monthly cap, fall back to EMAIL then IN_APP.
    let effectiveKey = channel;
    let note: string | null = null;
    let meteredSms = false;
    if (channel === 'SMS' && policy.smsCap != null && policy.smsUsage >= policy.smsCap) {
      if (recipient.email) {
        effectiveKey = 'EMAIL';
        note = 'sms monthly cap reached, delivered by email';
      } else {
        effectiveKey = 'IN_APP';
        note = 'sms monthly cap reached, held in-app';
      }
    } else if (channel === 'SMS') {
      meteredSms = true;
    }

    const adapter = channelFor(effectiveKey);
    if (!adapter) {
      summary.failed += 1;
      await finish('FAILED', `no adapter for channel ${effectiveKey}`);
      await auditDelivery('failed', 'FAILED', `no adapter for channel ${effectiveKey}`);
      continue;
    }

    if (effectiveKey === 'EMAIL' && !authTemplate) {
      try {
        const mail = await prepareEmail(db, notification, row, clock.now(), recipient.email ?? '');
        if (!mail) {
          // No SUPPRESSED enum in the current schema. Keep the deduplication
          // marker out of sent counts and never use it as a thread root.
          await finish('READ', 'Suppressed: stale action or recipient no longer eligible');
          summary.skipped++;
          continue;
        }
        notification.mail = mail;
        if (mail.cc?.length) {
          mail.instruction += ' The named recipient owns this action. Copied for information only.';
        }
      } catch (error) {
        console.error('[engr.email] Review failed', id, error);
        await finish('QUEUED', 'Email validation deferred');
        summary.held++;
        continue;
      }
    }

    if (
      effectiveKey === 'EMAIL' &&
      notification.entityType === 'work_order' &&
      notification.entityId
    ) {
      if (row.recipient_contractor_id != null) notification.portal = 'contractor';
      else if (row.recipient_technician_id != null) notification.portal = 'technician';
      // Only reference a previous message addressed to this same recipient on this order.

      try {
        const previous = await db.execute({
          sql: `SELECT id FROM notifications
                 WHERE org_id = ? AND entity_type = 'work_order' AND entity_id = ?
                   AND (channel = 'EMAIL' OR (channel = 'SMS' AND error = 'sms monthly cap reached, delivered by email'))
                   AND status IN ('SENT', 'READ') AND sent_at IS NOT NULL AND id <> ?
                   AND recipient_user_id IS ? AND recipient_contractor_id IS ? AND recipient_technician_id IS ?
                 ORDER BY sent_at, created_at, rowid LIMIT 1`,
          args: [
            orgId,
            notification.entityId,
            id,
            row.recipient_user_id == null ? null : String(row.recipient_user_id),
            row.recipient_contractor_id == null ? null : String(row.recipient_contractor_id),
            row.recipient_technician_id == null ? null : String(row.recipient_technician_id),
          ],
        });
        if (previous.rows.length) notification.threadRootId = String(previous.rows[0].id);
      } catch {
        // A threading lookup failure must never strand a claimed notification.
        console.warn('Work order email reference unavailable', id);
      }
    }

    if (lease && !(await startEmail(db, id, lease, clock.now()))) {
      summary.skipped++;
      continue;
    }
    const result = await adapter.send(notification, recipient, env);
    if (result.outcome === 'sent') {
      if (!(await finish('SENT', note, result.providerId, false, notification.mail?.cc))) continue;
      summary.sent += 1;
      if (authTemplate) await redactAuthMessage(db, id);
      const errorNote = note || null;
      if (meteredSms && effectiveKey === 'SMS') {
        await bumpSmsUsage(orgId, policy);
      }
      await auditDelivery('sent', 'SENT', errorNote);
    } else if (result.outcome === 'deferred') {
      summary.held += 1;
      const reason = [note, result.message].filter(Boolean).join('; ') || 'delivery deferred';
      await finish('QUEUED', reason);
      await auditDelivery('deferred', 'QUEUED', reason);
    } else {
      summary.failed += 1;
      await finish(
        'FAILED',
        [note, result.message].filter(Boolean).join('; ') || 'send failed',
        undefined,
        result.review,
      );
      await auditDelivery(
        'failed',
        'FAILED',
        [note, result.message].filter(Boolean).join('; ') || 'send failed',
      );
    }
  }

  return summary;
}
