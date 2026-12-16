import assert from 'node:assert/strict';
import test from 'node:test';
import { emailChannel } from '../src/lib/engr/notify/channels/email-resend.ts';
import { smsChannel } from '../src/lib/engr/notify/channels/sms-africastalking.ts';
import type { DeliveryEnv } from '../src/lib/engr/notify/env.ts';
import type {
  DeliveryRecipient,
  OutboundNotification,
} from '../src/lib/engr/notify/channels/types.ts';

const notification: OutboundNotification = {
  id: 'n1',
  orgId: 'org1',
  channel: 'EMAIL',
  subject: 'Work assigned',
  body: 'A work order is ready.',
  templateKey: 'work.assigned',
  entityType: 'work_order',
  entityId: 'wo1',
};
const recipient: DeliveryRecipient = {
  name: 'Engineer',
  email: 'engineer@example.com',
  phone: '+254700000000',
};
const disabled: DeliveryEnv = {
  mode: 'other',
  at: null,
  email: null,
  cronSecret: null,
  webhookSecret: null,
};

test('unconfigured email is deferred without contacting a provider', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('provider must not be contacted');
  };
  try {
    assert.deepEqual(await emailChannel.send(notification, recipient, disabled), {
      outcome: 'deferred',
      message: 'email delivery is not configured',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unconfigured SMS is deferred without contacting a provider', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('provider must not be contacted');
  };
  try {
    assert.deepEqual(await smsChannel.send(notification, recipient, disabled), {
      outcome: 'deferred',
      message: 'SMS delivery is not configured',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Resend HTTP acceptance is sent even if its optional response JSON is empty', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 202 });
  try {
    assert.deepEqual(
      await emailChannel.send(notification, recipient, {
        ...disabled,
        mode: 'production',
        email: { apiKey: 'test-key', from: 'Engineering <test@example.com>' },
      }),
      { outcome: 'sent', providerId: undefined },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('work order emails link directly to the recipient portal, including unnumbered updates', async () => {
  const originalFetch = globalThis.fetch;
  const messages: { text: string; headers?: Record<string, string> }[] = [];
  globalThis.fetch = async (_url, options) => {
    messages.push(JSON.parse(String(options?.body)));
    return new Response('{}', { status: 202 });
  };
  try {
    for (const portal of ['contractor', 'technician'] as const) {
      await emailChannel.send({
        ...notification, portal, threadRootId: 'earlier',
        subject: portal === 'technician' ? 'WO-2026-0012 assigned' : 'Work assigned',
      }, recipient, {
        ...disabled,
        mode: 'production',
        email: { apiKey: 'test-key', from: 'Engineering <test@example.com>' },
      });
    }
    assert.ok(messages[0].text.endsWith('/contractor/workorders/wo1'));
    assert.ok(messages[1].text.endsWith('/technician/workorders/wo1'));
    assert.ok(messages[1].headers?.['In-Reply-To']);
    assert.equal(messages[1].headers?.['In-Reply-To'], messages[1].headers?.References);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
