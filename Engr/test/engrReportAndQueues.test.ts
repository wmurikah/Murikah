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
const { POST: decide } = await import('../src/pages/engr/api/rfqs/[id]/procurement-decision.ts');
const { listPendingProcurement } = await import('../src/lib/engr/repos/rfqs.ts');
const { historyTime, workHistory } = await import('../src/lib/engr/workHistory.ts');
const { getPendingActions, getPendingNavigationCounts } = await import('../src/lib/engr/repos/navigationPending.ts');
const { assignmentReview } = await import('../src/lib/engr/repos/workOrderQueues.ts');
const { listForStationManager, listForEngineer, getWorkOrderForActor } =
  await import('../src/lib/engr/repos/workOrders.ts');
const { availableActions } = await import('../src/lib/engr/workflow/workOrderState.ts');
const { POST: intake } = await import('../src/pages/engr/api/requests/index.ts');
const { POST: finishJob } = await import('../src/pages/engr/api/workorders/[id]/jobcard.ts');
const { POST: closeJob } = await import('../src/pages/engr/api/workorders/[id]/confirm-closure.ts');
const { listQueue, getRequestById } = await import('../src/lib/engr/repos/requests.ts');
const { listForContractor, listForTechnician } =
  await import('../src/lib/engr/repos/workOrders.ts');
const { listCostsForOrganisation } = await import('../src/lib/engr/repos/workCosts.ts');
const { listBillsForOrganisation } = await import('../src/lib/engr/repos/bills.ts');
const { getDashboard } = await import('../src/lib/engr/repos/dashboard.ts');
const { getDashboardCharts } = await import('../src/lib/engr/repos/analytics.ts');
const { getJobCard, listSpares } = await import('../src/lib/engr/repos/jobCards.ts');
const { workOrderPath } = await import('../src/lib/engr/workOrderPath.ts');
const { listInApp } = await import('../src/lib/engr/repos/notifications.ts');
const { POST: staffOrder } = await import('../src/pages/engr/api/workorders/[id]/assign-technician.ts');
const { POST: techDecision } = await import('../src/pages/engr/api/workorders/[id]/technician-decision.ts');
const { POST: remind } = await import('../src/pages/engr/api/workorders/[id]/assignment-reminder.ts');
const { listTechniciansForContractor } = await import('../src/lib/engr/repos/techniciansPick.ts');
const { listTechniciansAdmin } = await import('../src/lib/engr/repos/adminTechnicians.ts');
const { getSla, updateSla, createSla, listSlasAdmin } = await import('../src/lib/engr/repos/adminSlas.ts');
const { assignmentDeadline, technicianLabel, nextStep } = await import('../src/lib/engr/workOrderGuidance.ts');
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

test('dashboard, registers and action badges agree beyond the former queue limits', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
    INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,technician_id,status,created_by)
      SELECT 'wo'||i,'o','WO-'||i,CASE WHEN i<180 THEN 's' ELSE 'b' END,'v','t',
      CASE i WHEN 1 THEN 'CLOSED' WHEN 2 THEN 'CANCELLED' WHEN 3 THEN 'CONTRACTOR_NOTIFIED' ELSE 'IN_PROGRESS' END,'creator' FROM n;
    INSERT INTO work_costs(org_id,work_order_id,contractor_id,status)
      VALUES ('o','wo1','v','PENDING_L1'), ('o','wo1','v','APPROVED');
    INSERT INTO bills(org_id,bill_no,contractor_id,status)
      VALUES ('o','B-1','v','PENDING_L3_FC'), ('o','B-2','v','PAID');
    INSERT INTO service_requests(id,org_id,station_id,raised_by,issue,request_no,status)
      SELECT 'r'||id,org_id,station_id,created_by,'Valve', 'SR-'||id,
        CASE id WHEN 'wo1' THEN 'REJECTED' WHEN 'wo2' THEN 'CLOSED' ELSE 'OPEN' END FROM work_orders;
  `);
  const actor = { ...manager, perms: [...manager.perms, 'requests.accept'] };
  const cards = await getDashboard(db, 'o');
  const charts = await getDashboardCharts(db, 'o');
  assert.equal((await listForEngineer(db, 'o')).length, 205);
  assert.equal((await listForEngineer(db, 'x')).length, 0);
  assert.equal((await listForContractor(db, 'o', 'vendor')).length, 205);
  assert.equal((await listForContractor(db, 'o', 'manager')).length, 0);
  assert.equal((await listForStationManager(db, 'o', 'station', false)).length, 179);
  assert.equal(cards.openWorkOrders.count, 203);
  for (const d of charts.openWorkByStation) {
    assert.equal(
      (await listForEngineer(db, 'o', undefined, d.key, undefined, true)).length,
      d.value,
    );
  }
  for (const d of charts.workOrdersByStatus) {
    assert.equal((await listForEngineer(db, 'o', d.key)).length, d.value);
  }
  for (const d of charts.requestsByPriority) {
    assert.equal(
      (await listQueue(db, 'o', 'manager', 'all', -1, { view: 'all', priority: d.key })).length,
      d.value,
    );
  }
  for (const d of charts.costPipeline) {
    assert.equal(
      (await listCostsForOrganisation(db, 'o', 0, -1, { status: d.key })).length,
      d.value,
    );
  }
  for (const d of charts.billPipeline) {
    assert.equal(
      (await listBillsForOrganisation(db, 'o', 0, -1, { status: d.key })).length,
      d.value,
    );
  }
  assert.equal(
    (await listCostsForOrganisation(db, 'o', 0, -1, { pending: true })).length,
    cards.pendingCostApprovals.count,
  );
  assert.equal(
    (await listBillsForOrganisation(db, 'o', 0, -1, { pending: true })).length,
    cards.pendingBillApprovals.count,
  );
  const actions = await listQueue(db, 'o', 'manager', 'all', -1, {
    view: 'action',
    perms: actor.perms,
  });
  assert.equal(actions.length, 203);
  assert.equal(
    actions.length,
    (await getPendingNavigationCounts(db, actor, '2026-12-15')).requests,
  );
  assert.equal(
    (
      await listQueue(db, 'o', 'station', 'all', -1, {
        view: 'history',
        stationManagerId: 'station',
      })
    ).length,
    2,
  );
  const vendor = {
    ...manager,
    userId: 'vendor',
    roles: ['CONTRACTOR'],
    perms: ['workorder.view', 'workorder.accept'],
  };
  const tech = {
    ...manager,
    userId: 'tech',
    roles: ['TECHNICIAN'],
    perms: ['workorder.view', 'jobcard.submit'],
  };
  assert.equal(
    (await listForContractor(db, 'o', 'vendor', vendor.perms)).length,
    (await getPendingNavigationCounts(db, vendor, '2026-12-15')).workorders,
  );
  assert.equal(
    (await listForTechnician(db, 'o', 'tech', tech.perms)).length,
    (await getPendingNavigationCounts(db, tech, '2026-12-15')).workorders,
  );
});

test('request intake validates station, category, upload and linked rejection before creating once', async (t) => {
  const db = await setup(t);
  const station = {
    ...manager,
    userId: 'station',
    roles: ['STATION_MANAGER'],
    perms: ['requests.view', 'requests.create'],
  };
  await db.executeMultiple(`
    INSERT INTO asset_categories(id,org_id,code,name) VALUES ('pump','o','P','Pump'),('tank','o','T','Tank');
    INSERT INTO assets(id,org_id,station_id,category_id,tag,name) VALUES ('a','o','s','pump','P1','Pump');
    INSERT INTO service_requests(id,org_id,station_id,raised_by,issue,request_no,status,rejection_reason)
      VALUES ('old','o','s','station','Pump','SR-1','REJECTED','Check the asset'),
             ('other','o','b','manager','Valve','SR-2','REJECTED','Other site');
  `);
  const send = (values: Record<string, string | File>) => {
    const body = new FormData();
    for (const [key, value] of Object.entries({
      station_id: 's',
      issue: 'Pump seal',
      asset_id: 'a',
      ...values,
    }))
      body.set(key, value);
    return intake({
      locals: { engr: station },
      request: new Request('https://demo.test/api/requests', {
        method: 'POST',
        headers: { accept: 'application/json' },
        body,
      }),
    } as Parameters<typeof intake>[0]);
  };
  assert.equal((await send({ category_id: 'tank' })).status, 422);
  assert.equal((await send({ station_id: 'b' })).status, 422);
  assert.equal((await send({ follow_up_to: 'other' })).status, 422);
  assert.equal((await send({ attachment_file: new File(['invalid'], 'x.jpg') })).status, 422);
  assert.equal(
    (await send({ attachment_file: new File([new Uint8Array(2097153)], 'x.jpg') })).status,
    422,
  );
  assert.equal(await getRequestById(db, 'o', 'other', 'station'), null);
  assert.equal(
    (await getRequestById(db, 'o', 'old', 'station'))?.rejectionReason,
    'Check the asset',
  );
  const response = await send({ follow_up_to: 'old' });
  assert.equal(response.status, 201);
  const created = await getRequestById(db, 'o', (await response.json()).id, 'station');
  assert.equal(created?.categoryName, 'Pump');
  assert.equal(created?.followUpTo, 'old');
  assert.equal((await db.execute('SELECT id FROM service_requests')).rows.length, 3);
  assert.equal((await send({ asset_id: '', category_id: 'tank' })).status, 201);
});

test('completion supports zero, one and six spares and a manager review before closure or reopening', async (t) => {
  const db = await setup(t);
  const technician = {
    ...manager,
    userId: 'tech',
    roles: ['TECHNICIAN'],
    perms: ['jobcard.submit', 'workorder.view'],
  };
  const station = {
    ...manager,
    userId: 'station',
    roles: ['STATION_MANAGER'],
    perms: ['jobcard.confirm', 'workorder.view'],
  };
  for (const n of [0, 1, 6]) {
    const id = 'job' + n;
    await db.execute({
      sql: "INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,technician_id,status,created_by) VALUES (?,'o',?,'s','v','t','IN_PROGRESS','creator')",
      args: [id, 'WO-' + n],
    });
    const parts = Object.fromEntries(
      Array.from({ length: n }, (_, i) => ['spare_' + (i + 1) + '_desc', 'Seal ' + i]),
    );
    assert.equal(
      (await post(finishJob, id, technician, { repair_done: 'Repaired pump', ...parts })).status,
      200,
    );
    const card = await getJobCard(db, 'o', id);
    assert.ok(card?.closureRequestedAt);
    assert.equal(card.repairDone, 'Repaired pump');
    assert.equal((await listSpares(db, 'o', card.id)).length, n);
    assert.equal((await post(closeJob, id, technician, { decision: 'confirm' })).status, 403);
    const result = await post(closeJob, id, station, {
      decision: n === 1 ? 'reopen' : 'confirm',
      reason: 'Still leaking',
    });
    assert.equal((await result.json()).status, n === 1 ? 'IN_PROGRESS' : 'CLOSED');
  }
});

test('work order inbox retains personal history and resolves the correct portal', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<105)
    INSERT INTO notifications(org_id,channel,recipient_technician_id,subject,entity_type,entity_id)
    SELECT 'o','IN_APP','t','Progress '||i,'work_order','job' FROM n;`);
  assert.equal((await listInApp(db, 'o', 'tech', -1)).length, 105);
  assert.equal((await listInApp(db, 'o', 'vendor', -1)).length, 0);
  assert.equal(workOrderPath('a/b', 'contractor'), '/contractor/workorders/a%2Fb');
  assert.equal(workOrderPath('job', 'technician'), '/technician/workorders/job');
  assert.equal(workOrderPath('job', 'station'), '/workorders/job');
});

test('personal queue uses badge scopes and resolves portal work and cancelled history', async t => {
  const db = await setup(t);
  await db.executeMultiple(`
    INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,status,created_by,created_at)
    VALUES ('a','o','WO-A','s','v','CONTRACTOR_NOTIFIED','creator','2026-01-01T06:00:00Z'),
           ('b','o','WO-B','s','v','CANCELLED','creator','2026-01-01T06:00:00Z');
    INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id,created_at)
    VALUES ('o','manager','cancel','work_order','b','2026-01-01T07:00:00Z');
  `);
  const vendor = { ...manager, userId: 'vendor', roles: ['CONTRACTOR'],
    perms: ['workorder.view','workorder.accept','quotes.view','quotes.submit','cost.view',
      'cost.create','cost.submit','bill.view','bill.submit'] };
  const today = '2026-01-01';
  assert.deepEqual(await getPendingNavigationCounts(db, vendor, today), { workorders: 1 });
  const items = await getPendingActions(db, vendor, today);
  assert.deepEqual(items.map(i => i.href), ['/contractor/workorders/a']);
  assert.deepEqual(await getPendingActions(db, { ...vendor, userId: 'tech' }, today), []);
  const all = { ...manager, perms: (await db.execute('SELECT key FROM permissions')).rows.map(r => String(r.key)) };
  assert.deepEqual(await getPendingActions(db, all, today), []);
  const detail = (await getWorkOrderForActor(db, 'o', 'b', 'org', 'manager'))!;
  assert.deepEqual(workHistory(detail).map(s => s.label), ['Created','Cancelled']);
  assert.equal(workHistory({ ...detail, cancelledAt: null }).at(-1)?.at, null);
  assert.equal(historyTime(detail.createdAt)?.local, '2026-01-01 09:00 EAT');
  assert.equal(historyTime(detail.cancelledAt!)?.utc, '2026-01-01 07:00:00 UTC');
  assert.equal(historyTime('2026-01-01T23:00:00Z')?.local, '2026-01-02 02:00 EAT');
});

for (const decision of ['return', 'cancel', 'approve']) {
  test('procurement ' + decision + ' checks independence, MFA and the reviewed award', async t => {
    const db = await setup(t);
    await db.executeMultiple(`
      INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status)
        VALUES ('r','o','SR-A','s','station','Pump','ACCEPTED');
      INSERT INTO rfqs(id,org_id,rfq_no,request_id,created_by,status,currency)
        VALUES ('a','o','RFQ-A','r','creator','SENT_TO_PROCUREMENT','KES');
      INSERT INTO quotes(id,org_id,rfq_id,contractor_id,total_minor,status,currency)
        VALUES ('q','o','a','v',50000,'SELECTED','KES');
      INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id)
        VALUES ('o','tech','rfq.award','rfq','a');
    `);
    const actor = { ...manager, perms: ['rfq.award'] };
    const today = '2026-01-01';
    const version = async () => (await listPendingProcurement(db, 'o'))[0].version;
    const body = { decision, reason: 'Pricing revised', version: await version(), confirm_cancel: 'a' };
    assert.deepEqual((await getPendingActions(db, actor, today)).map(i => i.href),
      ['/procurement/approvals?focus=a']);
    for (const userId of ['creator','tech']) {
      const ineligible = { ...actor, userId };
      assert.deepEqual(await getPendingNavigationCounts(db, ineligible, today), {});
      assert.deepEqual(await getPendingActions(db, ineligible, today), []);
      assert.equal((await post(decide, 'a', ineligible, body)).status, 403);
    }
    assert.equal((await post(decide, 'a', manager, body)).status, 403);
    assert.equal((await post(decide, 'a', { ...actor, mfaVerifiedAt: 0 }, body)).status, 403);
    assert.equal((await post(decide, 'a', actor, { ...body, decision: 'reject', cancel: 1 })).status, 422);
    if (decision === 'cancel') {
      for (const invalid of [{ confirm_cancel: '' }, { confirm_cancel: 'other' }, { reason: ' ' }]) {
        assert.equal((await post(decide, 'a', actor, { ...body, ...invalid })).status, 422);
      }
    }
    await db.execute("UPDATE quotes SET total_minor = 51000 WHERE id = 'q'");
    assert.equal((await post(decide, 'a', actor, body)).status, 409);
    body.version = await version();
    const response = await post(decide, 'a', actor, body);
    assert.equal(response.status, decision === 'approve' ? 201 : 200, await response.text());
    assert.equal((await post(decide, 'a', actor, body)).status, 409);
    const status = (await db.execute("SELECT status FROM rfqs WHERE id='a'")).rows[0].status;
    assert.equal(status, decision === 'cancel' ? 'CANCELLED' : decision === 'return' ? 'OPEN' : 'AWARDED');
    assert.equal((await db.execute('SELECT id FROM work_orders')).rows.length, decision === 'approve' ? 1 : 0);
    if (decision === 'return') {
      assert.equal((await db.execute('SELECT status FROM quotes')).rows[0].status, 'SUBMITTED');
    }
    if (decision === 'cancel') {
      const audit = await db.execute("SELECT after_json FROM audit_logs WHERE actor_user_id = 'manager'");
      assert.match(String(audit.rows[0].after_json), /Pricing revised/);
    }
  });
}

async function assignmentSetup(t: import('node:test').TestContext) {
  const db = await setup(t);
  await db.executeMultiple(`
    INSERT INTO user_roles(user_id,role_id) SELECT 'vendor',id FROM roles WHERE code='CONTRACTOR' AND org_id IS NULL;
    INSERT INTO user_roles(user_id,role_id) SELECT 'tech',id FROM roles WHERE code='TECHNICIAN' AND org_id IS NULL;
    INSERT INTO contractors(id,org_id,name) VALUES ('other','o','Other team');
    INSERT INTO technicians(id,org_id,contractor_id,full_name) VALUES ('empty','o','v','Unlinked');
    INSERT INTO work_orders(id,org_id,wo_no,station_id,created_by,contractor_id,status,contractor_accepted_at)
      VALUES ('a','o','WO-A','s','creator','v','CONTRACTOR_ACCEPTED','2026-01-01T06:00:00Z');
  `);
  return db;
}

test('assignment requires the owning contractor and a working technician login on that team', async t => {
  const db = await assignmentSetup(t);
  const contractor = { ...manager, roles: ['CONTRACTOR'], userId: 'vendor',
    perms: ['workorder.view','workorder.assign_technician'] };
  const assignTo = (technician_id: string, actor = contractor) =>
    post(staffOrder, 'a', actor, { technician_id });
  assert.equal((await assignTo('t', manager)).status, 403);
  assert.equal((await assignTo('t', { ...contractor, userId: 'creator' })).status, 403);
  assert.equal((await assignTo('empty')).status, 422);
  for (const change of [
    "UPDATE technicians SET contractor_id='other' WHERE id='t'",
    "UPDATE technicians SET contractor_id='v',status='INACTIVE' WHERE id='t'",
    "UPDATE technicians SET status='ACTIVE' WHERE id='t'; UPDATE users SET status='SUSPENDED' WHERE id='tech'",
    "UPDATE users SET status='ACTIVE' WHERE id='tech'; DELETE FROM user_roles WHERE user_id='tech'",
  ]) {
    await db.executeMultiple(change);
    assert.deepEqual(await listTechniciansForContractor(db,'o','v'), []);
    assert.equal((await assignTo('t')).status, 422);
  }
  assert.equal((await db.execute('SELECT id FROM notifications')).rows.length, 0);
  await db.execute("INSERT INTO user_roles(user_id,role_id) SELECT 'tech',id FROM roles WHERE code='TECHNICIAN' AND org_id IS NULL");
  assert.deepEqual((await listTechniciansForContractor(db, 'o', 'v')).map(t => t.id), ['t']);
  assert.deepEqual((await listTechniciansAdmin(db, 'o', 'v')).filter(t => t.ready).map(t => t.id), ['t']);
  assert.equal((await assignTo('t')).status, 200);
  assert.equal((await assignTo('t')).status, 409);
  const tech = { ...manager, roles: ['TECHNICIAN'], userId: 'tech', perms: ['workorder.execute','workorder.view'] };
  assert.equal((await post(techDecision, 'a', tech, {})).status, 422);
  const decline = await post(techDecision, 'a', tech, { decision: 'reject' }, true);
  assert.equal(decline.headers.get('location'), '/technician/workorders?declined=1');
  assert.equal(await getWorkOrderForActor(db,'o','a','technician','tech'), null);
  assert.equal((await assignTo('t')).status, 200);
  assert.equal((await post(techDecision, 'a', tech, { decision: 'accept' })).status, 200);
  const row = (await listForEngineer(db, 'o'))[0];
  assert.equal(nextStep(row)[0], 'Technician');
  assert.equal(nextStep({ ...row, arrivalPending: true })[0], 'Location manager');
});

test('manager reminders are tenant-scoped, rate limited and audited without changing the order', async t => {
  const db = await assignmentSetup(t);
  const send = (actor = manager, contractor_id = 'v') => post(remind, 'a', actor, { contractor_id });
  assert.equal((await send({ ...manager, orgId: 'x' })).status, 409);
  assert.equal((await send({ ...manager, perms: ['workorder.view'] })).status, 403);
  assert.equal((await send({ ...manager, roles: ['CONTRACTOR'] })).status, 403);
  assert.equal((await send(manager, 'other')).status, 409);
  await db.execute("UPDATE contractors SET portal_user_id=NULL WHERE id='v'");
  assert.equal((await send()).status, 409);
  await db.execute("UPDATE contractors SET portal_user_id='vendor' WHERE id='v'");
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 429);
  const queued = (await db.execute('SELECT * FROM notifications')).rows;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].recipient_contractor_id, 'v');
  assert.equal(queued[0].entity_id, 'a');
  assert.equal(queued[0].entity_type, 'work_order');
  assert.equal((await db.execute("SELECT actor_user_id FROM audit_logs WHERE action='workorder.assignment_reminder'")).rows[0].actor_user_id, 'manager');
  assert.equal((await listForEngineer(db,'o'))[0].status, 'CONTRACTOR_ACCEPTED');
  await db.execute("UPDATE audit_logs SET created_at='2020-01-01T00:00:00Z'");
  assert.equal((await send()).status, 202);
  await db.execute("UPDATE work_orders SET status='CANCELLED'");
  assert.equal((await send()).status, 409);
});

test('only the selected SLA assignment target drives pending deadlines, with distinct handoffs', async t => {
  const db = await assignmentSetup(t);
  const input = { name: 'Urgent', responseHours: 1, resolutionHours: 10, assignmentHours: 2, isDefault: true };
  const result = await createSla(db, manager, input);
  assert.ok(result.ok && result.id);
  const id = result.id;
  const list = async () => (await listForEngineer(db,'o'))[0];
  assert.equal(assignmentDeadline(await list()), null);
  await db.execute({ sql: 'UPDATE work_orders SET sla_id = ?', args: [id] });
  const row = await list();
  const due = Date.parse('2026-01-01T08:00:00Z');
  assert.equal(assignmentDeadline(row, due)?.overdue, false);
  assert.equal(assignmentDeadline(row, due + 1)?.overdue, true);
  assert.match(assignmentDeadline(row, due + 1)!.text, /11:00 EAT/);
  const detail = (await getWorkOrderForActor(db,'o','a','org','manager'))!;
  assert.equal(detail.assignmentDueAt, row.assignmentDueAt);
  assert.equal(technicianLabel(row), 'Awaiting contractor assignment');
  assert.equal(technicianLabel({ ...row, status: 'CANCELLED' }), 'Not applicable');
  assert.equal(technicianLabel({ ...row, status: 'CONTRACTOR_NOTIFIED' }), 'Awaiting contractor acceptance');
  assert.equal(nextStep({ ...row, source: 'LPO', status: 'CREATED' })[0], 'Procurement');
  assert.deepEqual(workHistory({ ...detail, status: 'CONTRACTOR_REJECTED' }).map(s => s.label),
    ['Created', 'Contractor declined']);
  assert.equal(technicianLabel({ ...row, status: 'CONTRACTOR_REJECTED' }), 'Contractor declined');
  assert.equal(assignmentDeadline({ ...row, status: 'TECH_ASSIGNED' }), null);
  assert.equal((await updateSla(db,manager,id,{ ...input, assignmentHours: -1 })).ok, false);
  assert.equal((await getSla(db,'o',id))?.assignmentHours, 2);
  assert.ok((await updateSla(db,manager,id,{ ...input, assignmentHours: null })).ok);
  assert.equal((await listSlasAdmin(db,'o'))[0].assignmentHours, null);
  assert.equal(assignmentDeadline(await list()), null);
});
