/**
 * Email via Resend. Sends the notification to the recipient's email, from the
 * verified EMAIL_FROM address. Outside production, or without credentials, it
 * does not call the provider and defers the row so it remains retryable.
 */
import { workOrderPath } from '../../workOrderPath.ts';
import type { Channel, OutboundNotification, SendResult } from './types';

interface ResendResponse {
  id?: string;
}

async function emailContent(notification: OutboundNotification, email: string) {
  const title = notification.subject ?? 'Engineering Rhythm notification';
  const number = title.match(/\bWO-\d{4}-\d+\b/)?.[0];
  if (notification.entityType !== 'work_order' || !notification.entityId) {
    return { subject: title, text: notification.body ?? title };
  }
  const url = 'https://engr.murikah.com' + workOrderPath(notification.entityId, notification.portal);
  const text = [title, notification.body, 'Open work order: ' + url].filter(Boolean).join('\n\n');
  if (!number) return { subject: title, text };
  // Keep recipient addresses and internal IDs out of the transport headers.
  const messageId = async (id: string) => {
    const key = JSON.stringify([
      notification.orgId,
      notification.entityId,
      email.trim().toLowerCase(),
      id,
    ]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(
      '',
    );
    return `<${hash}@engr.murikah.com>`;
  };
  const headers: Record<string, string> = { 'Message-ID': await messageId(notification.id) };
  if (notification.threadRootId) {
    const root = await messageId(notification.threadRootId);
    headers['In-Reply-To'] = root;
    headers.References = root;
  }
  return {
    subject: `Engineering Rhythm · Work order ${number}`,
    text,
    headers,
  };
}

export const emailChannel: Channel = {
  key: 'EMAIL',
  async send(notification, recipient, env): Promise<SendResult> {
    if (!recipient.email) return { outcome: 'failed', message: 'no email address on file' };
    if (env.mode !== 'production' || !env.email) {
      return { outcome: 'deferred', message: 'email delivery is not configured' };
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.email.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.email.from,
          to: [recipient.email],
          ...(await emailContent(notification, recipient.email)),
        }),
      });
      if (!res.ok) return { outcome: 'failed', message: `resend http ${res.status}` };
      // HTTP success is the provider's acceptance signal. A malformed or empty
      // optional response body must not cause a retry of an accepted auth link.
      let providerId: string | undefined;
      try {
        providerId = ((await res.json()) as ResendResponse).id;
      } catch {
        // The message was still accepted; its id is only diagnostic metadata.
      }
      return { outcome: 'sent', providerId };
    } catch (err) {
      return {
        outcome: 'failed',
        message: `resend error ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
};
