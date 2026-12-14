import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { runMigrations } from '../db/migrate.ts';
import { fixedClock } from '../src/lib/engr/time.ts';
import { runDispatch } from '../src/lib/engr/notify/dispatch.ts';
import { MAX_BYTES, parseUpload } from '../src/lib/engr/repos/attachments.ts';
import { stationMapUrl } from '../src/lib/engr/stationPin.ts';

// Load the actual Astro endpoints against a disposable DB without Worker credentials.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@engr/env' || specifier === '@engr/db') {
      const source =
        'export const getEngrEnv = () => ({}); export const getDb = () => globalThis.trialDb;';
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
const { createStation, updateStation, getStation } =
  await import('../src/lib/engr/repos/adminStations.ts');
const { getWorkOrderForActor, listForContractor } =
  await import('../src/lib/engr/repos/workOrders.ts');
const { POST: raise } = await import('../src/pages/engr/api/requests/index.ts');
const { POST: decide } =
  await import('../src/pages/engr/api/workorders/[id]/contractor-decision.ts');
const { POST: attach } = await import('../src/pages/engr/api/workorders/[id]/jobcard-file.ts');
const { GET: download } = await import('../src/pages/engr/api/attachments/[id].ts');
hooks.deregister();

const contractor = {
  orgId: 'o',
  userId: 'c',
  roles: ['CONTRACTOR'],
  perms: ['workorder.view', 'workorder.accept', 'jobcard.view'],
};
const tech = {
  ...contractor,
  userId: 't',
  roles: ['TECHNICIAN'],
  perms: ['workorder.view', 'jobcard.view', 'jobcard.submit'],
};
const manager = {
  ...contractor,
  userId: 'm',
  roles: ['STATION_MANAGER'],
  perms: ['requests.create', 'requests.view', 'workorder.view', 'jobcard.view'],
};
const pdf = new File(['%PDF-1.4\ntrial'], 'repair.pdf', { type: 'application/pdf' });
function context(engr: typeof contractor, id: string, fields: Record<string, File | string> = {}) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  return {
    request: new Request('https://engr.murikah.com/api/', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body,
    }),
    locals: { engr },
    params: { id },
  };
}

test('reject invalid, oversized and incorrectly labelled uploads', async () => {
  assert.equal(await parseUpload(new File(['html'], 'photo.png')), null);
  assert.equal(
    await parseUpload(new File(['%PDF-', new Uint8Array(MAX_BYTES)], 'large.pdf')),
    null,
  );
  const mp4 = new File(['0000ftypmp42'], 'clip.mp4');
  assert.equal(await parseUpload(mp4), null);
  assert.equal((await parseUpload(mp4, true))?.kind, 'VIDEO');
});

test('station pins, request uploads, contractor decisions, review documents and work order email threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'engr-trial-'));
  const db = createClient({ url: 'file:' + join(dir, 'test.db') });
  globalThis.trialDb = db;
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 202 });
  };
  try {
    await runMigrations(db);
    await db.batch(
      [
        "INSERT INTO organisations(id,name,slug) VALUES ('o','Trial','trial')",
        "INSERT INTO organisations(id,name,slug,parent_org_id) VALUES ('a','Branch','branch','o')",
        ...['c', 'm', 't', 'other'].map((id) => ({
          sql: "INSERT INTO users(id,org_id,full_name,email) VALUES (?, 'o', ?, ?)",
          args: [id, id, id + '@example.test'],
        })),
        "INSERT INTO contractors(id,org_id,name,portal_user_id,email) VALUES ('vendor','o','Vendor','c','vendor@example.test')",
        "INSERT INTO technicians(id,org_id,contractor_id,full_name,portal_user_id) VALUES ('tech','o','vendor','Tech','t')",
      ],
      'write',
    );
    const admin = { orgId: 'o', userId: 'm', roles: ['ADMIN'] };
    const data = {
      name: 'Trial',
      affiliateOrgId: 'a',
      regionId: null,
      address: null,
      stationManagerId: null,
      isBase: false,
      status: 'ACTIVE',
    };
    const pin = { latitude: 0, longitude: 36.81 };
    const created = await createStation(db, admin, { ...data, pin });
    assert.ok(created.ok && created.id);
    const station = created.id;
    for (const invalid of [
      { latitude: 91, longitude: 0 },
      { latitude: null, longitude: 1 },
      { latitude: 0, longitude: NaN },
    ]) {
      assert.equal((await updateStation(db, admin, station, { ...data, pin: invalid })).ok, false);
    }
    assert.equal((await updateStation(db, admin, station, data)).ok, true);
    assert.equal(stationMapUrl((await getStation(db, 'o', station))!), stationMapUrl(pin));
    await db.execute("UPDATE stations SET station_manager_id = 'm'");
    const fields = { station_id: station, issue: 'Pump service' };
    assert.equal(
      (
        await raise(
          context(manager, '', { ...fields, attachment_file: new File(['bad'], 'x.pdf') }),
        )
      ).status,
      422,
    );
    assert.equal((await db.execute('SELECT * FROM service_requests')).rows.length, 0);
    const raised = await raise(context(manager, '', { ...fields, attachment_file: pdf }));
    assert.equal(raised.status, 201);
    const request = (await raised.json()).id;
    const fileId = String(
      (await db.execute("SELECT id FROM attachments WHERE entity_type='service_request'")).rows[0]
        .id,
    );
    const file = await download(context(manager, fileId));
    assert.equal(await file.text(), await pdf.text());
    assert.match(file.headers.get('Content-Disposition')!, /^attachment/);
    assert.equal((await download(context({ ...manager, userId: 'other' }, fileId))).status, 404);
    assert.equal((await download(context({ ...manager, orgId: 'a' }, fileId))).status, 404);

    for (const id of ['1', '2']) {
      await db.execute({
        sql: "INSERT INTO work_orders(id,org_id,wo_no,request_id,station_id,contractor_id,created_by,status) VALUES (?, 'o', ?, ?, ?, 'vendor', 'm', 'CONTRACTOR_NOTIFIED')",
        args: [id, 'WO-2026-000' + id, id === '1' ? request : null, station],
      });
    }
    const wo = await getWorkOrderForActor(db, 'o', '1', 'contractor', 'c');
    assert.ok(wo);
    assert.equal(wo.scope, fields.issue);
    assert.equal(stationMapUrl(wo), stationMapUrl(pin));
    assert.equal(await getWorkOrderForActor(db, 'o', '1', 'contractor', 'other'), null);
    assert.equal((await listForContractor(db, 'o', 'c')).length, 2);
    const job = { job_card_file: pdf };
    assert.equal((await attach(context(contractor, '1', job))).status, 403);
    assert.equal((await decide(context(contractor, '1'))).status, 422);
    const other = { ...contractor, userId: 'other' };
    assert.equal((await decide(context(other, '1', { decision: 'accept' }))).status, 403);
    assert.equal((await decide(context(contractor, '1', { decision: 'accept' }))).status, 200);
    assert.equal((await decide(context(contractor, '1', { decision: 'reject' }))).status, 409);
    assert.equal(
      (await decide(context(contractor, '2', { decision: 'reject', reason: 'Unavailable' })))
        .status,
      200,
    );
    assert.equal((await attach(context(other, '1', job))).status, 404);
    assert.equal((await attach(context(contractor, '1', job))).status, 201);
    assert.equal(
      (await db.execute("SELECT status FROM work_orders WHERE id='1'")).rows[0].status,
      'CONTRACTOR_ACCEPTED',
    );
    await db.execute(
      "UPDATE work_orders SET technician_id='tech', status='IN_PROGRESS' WHERE id='1'",
    );
    assert.equal((await attach(context(tech, '1', job))).status, 201);
    const files = await db.execute(
      "SELECT id FROM attachments WHERE entity_type='work_order_job_card'",
    );
    assert.equal(files.rows.length, 2);
    const jobFile = String(files.rows[0].id);
    assert.equal((await download(context(manager, jobFile))).status, 200);
    assert.equal((await download(context(other, jobFile))).status, 404);
    assert.equal(
      (await download(context({ ...manager, perms: ['workorder.view'] }, jobFile))).status,
      404,
    );
    await db.execute("UPDATE work_orders SET status='CLOSED' WHERE id='1'");
    assert.equal((await attach(context(tech, '1', job))).status, 403);
    assert.equal(
      (await db.execute("SELECT id FROM audit_logs WHERE action='jobcard.upload'")).rows.length,
      2,
    );

    // A message for a different recipient on the same work order cannot become the thread root.
    await db.execute("INSERT INTO notifications(org_id,channel,recipient_user_id,entity_type,entity_id,status,sent_at) VALUES ('o','EMAIL','m','work_order','1','SENT','2026-01-01')");
    const clock = fixedClock(new Date('2026-12-14T09:00:00Z'));
    for (const [id, title] of [
      ['1', 'Assigned'],
      ['1', 'Closed'],
      ['2', 'Assigned'],
    ]) {
      await db.execute({
        sql: "INSERT INTO notifications(org_id,channel,recipient_contractor_id,entity_type,entity_id,subject,body) VALUES ('o','EMAIL','vendor','work_order',?,?,?)",
        args: [id, title + ' WO-2026-000' + id, title],
      });
      await runDispatch(
        db,
        {
          mode: 'production',
          email: { apiKey: 'fake', from: 'test@example.test' },
          at: null,
          cronSecret: null,
          webhookSecret: null,
        },
        clock,
        { limit: 20 },
      );
    }
    assert.equal(sent.length, 3);
    assert.equal(sent[0].subject, sent[1].subject);
    assert.match(sent[1].text, /Closed/);
    assert.match(sent[0].text, /contractor\/workorders\/1/);
    assert.equal(sent[0].headers.References, undefined);
    assert.ok(sent[0].headers['Message-ID']);
    assert.equal(sent[1].headers['In-Reply-To'], sent[0].headers['Message-ID']);
    assert.equal(sent[1].headers.References, sent[0].headers['Message-ID']);
    assert.notEqual(sent[0].headers['Message-ID'], sent[1].headers['Message-ID']);
    assert.notEqual(sent[0].subject, sent[2].subject);
    assert.equal(sent[2].headers.References, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.trialDb;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
