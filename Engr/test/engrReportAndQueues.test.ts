import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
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
        'export const getEngrEnv = () => ({}); export const getDb = () => globalThis.workflowDb;';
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
const { GET: download } = await import('../src/pages/engr/api/reports/export.ts');
const { POST: assign } = await import('../src/pages/engr/api/requests/[id]/assign-contractor.ts');
const { POST: confirm } = await import('../src/pages/engr/api/workorders/[id]/confirm-arrival.ts');
const { POST: submit } = await import('../src/pages/engr/api/workorders/[id]/jsa.ts');
const { REPORTS, reportFilters, reportResults, parseReportDates } =
  await import('../src/lib/engr/reports/catalog.ts');
const { getPendingNavigationCounts } = await import('../src/lib/engr/repos/navigationPending.ts');
const { assignmentReview } = await import('../src/lib/engr/repos/workOrderQueues.ts');
const { listForStationManager, listForEngineer, getWorkOrderForActor } =
  await import('../src/lib/engr/repos/workOrders.ts');
const { availableActions } = await import('../src/lib/engr/workflow/workOrderState.ts');
hooks.deregister();

const manager = {
  orgId: 'o',
  userId: 'manager',
  roles: ['ENGINEERING_MANAGER'],
  perms: ['workorder.view', 'requests.view', 'workorder.assign', 'reports.view', 'reports.export'],
  mfaEnabled: true,
  mfaVerifiedAt: Math.floor(Date.now() / 1000),
};

async function setup(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'engr-queues-'));
  const db = createClient({ url: 'file:' + join(dir, 'test.db') });
  const state = globalThis as typeof globalThis & { workflowDb?: typeof db };
  state.workflowDb = db;
  t.after(() => {
    delete state.workflowDb;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await runMigrations(db);
  await db.executeMultiple(readFileSync(new URL('../db/seed.sql', import.meta.url), 'utf8'));
  await db.batch([
    "INSERT INTO organisations(id,name,slug) VALUES ('o','Trial','trial'),('x','Other','other')",
    ...['manager', 'creator', 'station', 'tech', 'vendor'].map((id) => ({
      sql: "INSERT INTO users(id,org_id,full_name,email) VALUES (?,'o',?,?)",
      args: [id, id, id + '@example.test'],
    })),
    "INSERT INTO stations(id,org_id,code,name,station_manager_id) VALUES ('s','o','GP','Green Park','station'), ('b','o','BH','Bahati',NULL), ('x','x','X','Green Park',NULL)",
    "INSERT INTO contractors(id,org_id,name,portal_user_id,is_prequalified) VALUES ('v','o','Demo Services','vendor',1)",
    "INSERT INTO technicians(id,org_id,contractor_id,full_name,portal_user_id) VALUES ('t','o','v','Technician','tech')",
  ]);
  return db;
}

function post(
  route: typeof assign,
  id: string,
  engr: typeof manager,
  body: object = {},
  html = false,
) {
  const request = new Request('https://demo.test/api/', {
    method: 'POST',
    headers: {
      accept: html ? 'text/html' : 'application/json',
      'content-type': 'application/json',
      referer: 'https://demo.test/workorders/wo',
    },
    body: JSON.stringify(body),
  });
  return route({
    request,
    locals: { engr },
    params: { id },
    redirect: (path: string, status: number) =>
      new Response(null, { status, headers: { location: path } }),
  } as Parameters<typeof route>[0]);
}

test('reports filter the full authorised set before preview, count and every export', async (t) => {
  const db = await setup(t);
  const report = REPORTS.find((r) => r.id === 'work_orders')!;
  const dates = parseReportDates('2026-12-01', '2026-12-31')!;
  const preview = (query: string) =>
    reportResults(db, 'o', report, dates, 50, reportFilters(report, new URLSearchParams(query))!);
  const file = (query: string, engr = manager) =>
    download({
      request: new Request(
        'https://demo.test/api/reports/export?report=work_orders&from=2026-12-01&to=2026-12-31&' +
          query,
      ),
      locals: { engr },
    } as Parameters<typeof download>[0]);
  for (const definition of REPORTS) {
    const criteria = reportFilters(definition, new URLSearchParams('q=sample'))!;
    assert.equal((await reportResults(db, 'o', definition, dates, 50, criteria)).count, 0);
  }
  await db.execute(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<80)
    INSERT INTO work_orders(id,org_id,wo_no,station_id,created_by,created_at)
    SELECT printf('%03d',v),'o',printf('WO-%03d',v),CASE WHEN v<=60 THEN 's' ELSE 'b' END,'creator','2026-12-15' FROM n`);
  await db.execute(`INSERT INTO work_orders(org_id,wo_no,station_id,created_by,created_at) VALUES
    ('o','OUTSIDE','s','creator','2026-11-30'),('x','PRIVATE','x','creator','2026-12-15')`);
  const query = 'q=green+park&filter.station=Green+Park&filter.status=CREATED';
  const sample = await preview(query);
  assert.equal((await preview('')).count, 80);
  assert.equal((await preview('q=WO-001')).count, 1);
  assert.equal((await preview('filter.station=Green+Park&filter.station=Bahati')).count, 80);
  assert.equal((await preview('q=%25')).count, 0);
  assert.equal(sample.count, 60);
  assert.equal(sample.rows.length, 50);
  const ids = Array.from({ length: 60 }, (_, i) => 'WO-' + String(60 - i).padStart(3, '0'));
  assert.deepEqual(
    sample.rows.map((r) => r[0]),
    ids.slice(0, 50),
  );
  for (const format of ['xlsx', 'docx', 'csv', 'pdf', 'svg']) {
    const res = await file(query + '&format=' + format);
    assert.equal(res.status, 200);
    const text = await res.text();
    if (format === 'svg') assert.match(text, /60 records/);
    else assert.deepEqual(text.match(/WO-\d{3}/g), ids, format);
    assert.doesNotMatch(text, /Bahati|PRIVATE|OUTSIDE/);
  }
  assert.equal((await file('filter.hidden=yes')).status, 400);
  assert.equal((await file('', { ...manager, roles: ['STATION_MANAGER'] })).status, 403);
  assert.equal(
    (await file('', { ...manager, perms: ['reports.view', 'reports.export'] })).status,
    403,
  );
  await db.execute(`WITH RECURSIVE n(v) AS (SELECT 81 UNION ALL SELECT v+1 FROM n WHERE v<501)
    INSERT INTO work_orders(org_id,wo_no,station_id,created_by,created_at)
    SELECT 'o','WO-'||v,'s','creator','2026-12-15' FROM n`);
  assert.equal((await preview('')).count, 501);
  assert.equal((await file('')).status, 422);
  assert.equal((await file(query)).status, 200);
  await db.execute("DELETE FROM work_orders WHERE wo_no='WO-501'");
  assert.equal((await file('')).status, 200);
});

test('request drafts route to a second manager and cannot notify an unprepared contractor', async (t) => {
  const db = await setup(t);
  await db.batch([
    "INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status) VALUES ('r','o','SR-01','s','station','Pump','ACCEPTED')",
    "INSERT INTO work_orders(id,org_id,wo_no,request_id,station_id,contractor_id,created_by) VALUES ('wo','o','WO-01','r','s','v','creator')",
  ]);
  const counts = (actor = manager) => getPendingNavigationCounts(db, actor, '2026-12-15');
  const release = (actor = manager) => post(assign, 'r', actor, { work_order_id: 'wo' });
  const creator = { ...manager, userId: 'creator' };
  const draft = (await listForEngineer(db, 'o'))[0].draft;
  assert.equal(assignmentReview(manager, draft)?.blocked, true);
  assert.equal(assignmentReview(creator, draft)?.href, null);
  assert.equal(assignmentReview({ ...manager, perms: ['workorder.view'] }, draft)?.href, null);
  assert.equal((await release()).status, 422);
  assert.equal((await counts()).workorders, undefined);
  assert.equal((await listForEngineer(db, 'o', undefined, undefined, 'manager')).length, 0);
  await db.execute(
    "INSERT INTO user_roles(user_id,role_id) SELECT 'vendor',id FROM roles WHERE code='CONTRACTOR' AND org_id IS NULL",
  );
  const detail = await getWorkOrderForActor(db, 'o', 'wo', 'org', 'manager');
  assert.equal(assignmentReview(manager, detail?.draft)?.href, '/requests/r#review-assignment');
  assert.equal((await counts()).workorders, 1);
  assert.equal((await listForEngineer(db, 'o', undefined, undefined, 'manager')).length, 1);
  assert.equal((await listForEngineer(db, 'o', undefined, undefined, 'creator')).length, 0);
  assert.equal((await counts(creator)).workorders, undefined);
  assert.equal((await release(creator)).status, 403);
  assert.equal((await release({ ...manager, roles: ['CONTRACTOR'] })).status, 403);
  assert.equal((await release({ ...manager, orgId: 'x' })).status, 404);
  assert.equal((await db.execute('SELECT * FROM notifications')).rows.length, 0);
  assert.equal((await release()).status, 201);
  assert.equal((await release()).status, 409);
  assert.equal((await counts()).workorders, undefined);
  assert.equal((await listForEngineer(db, 'o', undefined, undefined, 'manager')).length, 0);
  assert.equal(
    (await db.execute("SELECT * FROM notifications WHERE template_key='workorder.assigned'")).rows
      .length,
    1,
  );
  assert.equal((await listForEngineer(db, 'o'))[0].status, 'CONTRACTOR_NOTIFIED');
});

test('station badge, queue, detail, and transition agree before and after a technician request', async (t) => {
  const db = await setup(t);
  await db.execute(
    "INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,technician_id,status,created_by) VALUES ('wo','o','WO-1','s','v','t','TECH_ACCEPTED','creator')",
  );
  const station = {
    ...manager,
    userId: 'station',
    roles: ['STATION_MANAGER'],
    perms: ['workorder.view', 'arrival.confirm'],
  };
  const tech = {
    ...manager,
    userId: 'tech',
    roles: ['TECHNICIAN'],
    perms: ['workorder.view', 'jsa.submit'],
  };
  async function check(n: number) {
    const counts = await getPendingNavigationCounts(db, station, '2026-12-15');
    assert.equal(counts.stationConfirmations ?? 0, n);
    assert.equal((await listForStationManager(db, 'o', 'station')).length, n);
    assert.equal((await listForStationManager(db, 'o', 'manager')).length, 0);
    const detail = (await getWorkOrderForActor(db, 'o', 'wo', 'station', 'station'))!;
    assert.equal(detail.arrivalPending, Boolean(n));
    assert.equal(availableActions(station, detail).includes('confirm_arrival'), Boolean(n));
  }
  await check(0);
  assert.equal((await post(confirm, 'wo', station)).status, 409);
  assert.equal((await post(submit, 'wo', tech)).status, 200);
  assert.equal((await post(submit, 'wo', tech)).status, 409);
  await check(1);
  assert.equal((await post(confirm, 'wo', { ...station, userId: 'manager' })).status, 403);
  assert.equal((await post(confirm, 'wo', station)).status, 200);
  await check(0);
  const stale = await post(confirm, 'wo', station, {}, true);
  assert.equal(stale.headers.get('location'), '/workorders/wo?error=arrival_unavailable');
  assert.equal(
    (await db.execute("SELECT * FROM site_arrivals WHERE confirmation_status='CONFIRMED'")).rows
      .length,
    1,
  );
});
