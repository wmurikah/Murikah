import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { runMigrations } from '../db/migrate.ts';
// Load the actual Astro endpoints against a disposable DB without Worker credentials.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@engr/env' || specifier === '@engr/db') {
      const source =
        'export const getEngrEnv = () => ({}); export const getDb = () => globalThis.reversalDb;';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
    if (specifier.startsWith('@engr/')) {
      return next(
        new URL('../src/lib/engr/' + specifier.slice(6) + '.ts', import.meta.url).href,
        context,
      );
    }
    if (
      specifier.startsWith('.') &&
      !specifier.endsWith('.ts') &&
      context.parentURL?.includes('/src/lib/engr/')
    ) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { GET, POST } = await import('../src/pages/engr/api/payments/[id]/reverse.ts');
hooks.deregister();

const finance = {
  orgId: 'o',
  userId: 'u',
  perms: ['payment.view', 'payment.reverse'],
  mfaEnabled: true,
  mfaVerifiedAt: Math.floor(Date.now() / 1000),
};

function call(id: string, body?: object, actor = finance) {
  const method = body ? 'POST' : 'GET';
  const request = new Request(`https://demo.test/api/payments/${id}/reverse`, {
    method,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const route = body ? POST : GET;
  return route({ request, locals: { engr: actor }, params: { id } } as Parameters<typeof route>[0]);
}

test('payment reversal requires a current review, confirmation, permission and a reason', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'engr-reversal-'));
  const db = createClient({ url: 'file:' + join(dir, 'test.db') });
  const state = globalThis as typeof globalThis & { reversalDb?: typeof db };
  state.reversalDb = db;
  t.after(() => {
    delete state.reversalDb;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await runMigrations(db);
  await db.batch([
    "INSERT INTO organisations(id,name,slug) VALUES ('o','Trial','trial')",
    "INSERT INTO users(id,org_id,full_name,email) VALUES ('u','o','Finance','user@example.test')",
    "INSERT INTO contractors(id,org_id,name) VALUES ('v','o','Supplier')",
    `INSERT INTO bills(id,org_id,contractor_id,bill_no,total_minor,status) VALUES
      ('b','o','v','Bill 1',10000,'PAID'),
      ('partial','o','v','Bill 2',10000,'APPROVED_READY_FOR_PAYMENT')`,
    `INSERT INTO payments(id,org_id,bill_id,amount_minor,reference,status) VALUES
      ('p','o','b',6000,'TX1','RECORDED'), ('q','o','b',4000,'TX2','RECONCILED'),
      ('r','o','partial',2000,NULL,'RECORDED'), ('old','o','partial',8000,NULL,'REVERSED')`,
  ]);
  const snapshot = async (id: string) => {
    const res = await call(id);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    return (await res.json()).review;
  };
  const payment = await snapshot('p');
  assert.equal(payment.reference, 'TX1');
  assert.equal(payment.contractorName, 'Supplier');
  assert.equal(payment.billNo, 'Bill 1');
  assert.equal(payment.outstandingMinor, 0);
  assert.equal(payment.resultingMinor, 6000);
  assert.equal(payment.reopens, true);
  const valid = { reason: ' Duplicate ', confirm: 'p', reviewKey: payment.reviewKey };
  for (const actor of [
    { ...finance, perms: ['payment.view'] },
    { ...finance, mfaVerifiedAt: 1 },
  ]) {
    assert.equal((await call('p', undefined, actor)).status, 403);
    assert.equal((await call('p', valid, actor)).status, 403);
  }
  const outsider = { ...finance, orgId: 'other' };
  assert.equal((await call('p', undefined, outsider)).status, 404);
  assert.equal((await call('p', valid, outsider)).status, 404);
  for (const change of [
    { confirm: 'q' },
    { reason: ' ' },
    { reason: 'x'.repeat(501) },
    { reviewKey: '' },
  ]) {
    assert.equal((await call('p', { ...valid, ...change })).status, 422);
  }
  assert.equal((await call('p', {})).status, 422);
  assert.equal((await call('p', { ...valid, reviewKey: 'stale' })).status, 409);
  assert.equal((await db.execute('SELECT * FROM audit_logs')).rows.length, 0);

  // Failure after changing the payment must also roll back its audit log.
  await db.execute(`CREATE TRIGGER fail_reopen BEFORE UPDATE OF status ON bills
    BEGIN SELECT RAISE(ABORT, 'failed reopen'); END`);
  await assert.rejects(async () => call('p', valid), /failed reopen/);
  await db.execute('DROP TRIGGER fail_reopen');
  assert.equal((await snapshot('p')).reviewKey, payment.reviewKey);
  assert.equal((await db.execute('SELECT * FROM audit_logs')).rows.length, 0);

  const other = await snapshot('q');
  assert.equal((await call('p', valid)).status, 200);
  assert.equal((await call('p', valid)).status, 409);
  assert.equal(
    (await call('q', { ...valid, confirm: 'q', reviewKey: other.reviewKey })).status,
    409,
  );
  const updated = await snapshot('q');
  assert.equal(updated.billStatus, 'APPROVED_READY_FOR_PAYMENT');
  assert.equal(updated.outstandingMinor, 6000);
  const log = (await db.execute("SELECT * FROM audit_logs WHERE action='payment.reverse'")).rows;
  assert.equal(log.length, 1);
  assert.equal(log[0].actor_user_id, 'u');
  assert.equal(log[0].entity_id, 'p');
  assert.deepEqual(JSON.parse(String(log[0].after_json)), {
    reason: 'Duplicate',
    bill_id: 'b',
    currency: 'KES',
    amount_minor: 6000,
    outstanding_before_minor: 0,
    outstanding_after_minor: 6000,
  });

  const partial = await snapshot('r');
  assert.equal(partial.outstandingMinor, 8000);
  assert.equal(partial.resultingMinor, 10000);
  assert.equal(partial.reopens, false);
  assert.equal(
    (await call('r', { ...valid, confirm: 'r', reviewKey: partial.reviewKey })).status,
    200,
  );
  assert.equal(
    (await db.execute("SELECT * FROM audit_logs WHERE action='bill.reopen'")).rows.length,
    1,
  );
});
