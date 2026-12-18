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
const { availableActions, applyTransition } = await import('../src/lib/engr/workflow/workOrderState.ts');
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
const { POST: routeEngineer } = await import('../src/pages/engr/api/requests/[id]/engineer.ts');
const { POST: inviteReminder } = await import('../src/pages/engr/api/rfqs/[id]/remind.ts');
const { loadTasks, kinds, loadPolicy, readTask } = await import('../src/lib/engr/workflow/monitor.ts');
const { scanWorkflowAlerts, savePolicy } = await import('../src/lib/engr/workflow/alerts.ts');
const { setScheduleStatus } = await import('../src/lib/engr/repos/pm.ts');
const { evaluateOccurrence } = await import('../src/lib/engr/workflow/pmScan.ts');
const { allocateOccurrence } = await import('../src/lib/engr/workflow/pmAllocate.ts');
const { billEligibility } = await import('../src/lib/engr/workflow/billState.ts');
const { listReadyBills, recordPayment } = await import('../src/lib/engr/repos/payments.ts');
const { POST: configureAlerts } = await import('../src/pages/engr/api/admin/workflow-alerts.ts');
const { listPendingCosts } = await import('../src/lib/engr/repos/workCosts.ts');
const { listPendingBills } = await import('../src/lib/engr/repos/bills.ts');
const { createRfqWithInvitations } = await import('../src/lib/engr/repos/rfqs.ts');
const { rfqStage, dueTime, label, causeCode, failure } = await import('../src/lib/engr/workflow/presentation.ts');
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
  // A pending arrival alone must also suppress duplicate technician actions.
  await db.execute("INSERT INTO site_arrivals(org_id,work_order_id,technician_id) VALUES ('o','wo','t')");
  await check(1);
  assert.deepEqual(await getPendingActions(db, tech, '2026-12-15'), []);
  await db.execute("DELETE FROM site_arrivals WHERE work_order_id='wo'");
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
  assert.equal(items[0].task?.owner, 'Demo Services');
  assert.equal(items[0].task?.escalation, 'Engineering manager');
  assert.deepEqual(await getPendingActions(db, { ...vendor, userId: 'tech' }, today), []);
  const all = { ...manager, perms: (await db.execute('SELECT key FROM permissions')).rows.map(r => String(r.key)) };
  assert.deepEqual(await getPendingActions(db, all, today), []);
  const detail = (await getWorkOrderForActor(db, 'o', 'b', 'org', 'manager'))!;
  assert.deepEqual(workHistory(detail).map(s => s.label), ['Created','Cancelled']);
  assert.equal(workHistory({ ...detail, cancelledAt: null }).at(-1)?.at, null);
  assert.equal(historyTime(detail.createdAt)?.local, '2026-01-01 09:00 EAT');
  assert.equal(historyTime(detail.cancelledAt!)?.precise, '2026-01-01 10:00:00 EAT');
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

test('Routing, rejection and independent replacement preserve the previous order', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO user_roles(user_id,role_id) SELECT 'creator',id FROM roles WHERE code='ENGINEER';
 INSERT INTO user_roles(user_id,role_id) SELECT 'vendor',id FROM roles WHERE code='CONTRACTOR';
 INSERT INTO contractors(id,org_id,name,is_prequalified) VALUES('other','o','other',1);
 INSERT INTO contractor_stations(org_id,contractor_id,station_id) VALUES('o','v','s');
 INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status) VALUES ('r','o','SR-01','s','station','Pump','ACCEPTED');
 INSERT INTO work_orders(id,org_id,wo_no,request_id,station_id,created_by,contractor_id,status) VALUES ('old','o','WO-01','r','s','creator','other','CONTRACTOR_REJECTED');`);
  const router = { ...manager, perms: [...manager.perms, 'engineer_assignments.manage'] };
  assert.equal(
    (await post(routeEngineer, 'r', { ...router, mfaVerifiedAt: 0 }, { engineer_id: 'creator' }))
      .status,
    403,
  );
  const body = { engineer_id: 'creator' };
  assert.equal((await post(routeEngineer, 'r', manager, body)).status, 403);
  assert.equal((await post(routeEngineer, 'r', router, body)).status, 200);
  assert.equal((await post(routeEngineer, 'r', router, body)).status, 409);
  const creator = { ...manager, userId: 'creator', perms: [...manager.perms, 'workorder.create'] };
  const replace = (id: string) =>
    post(assign, 'r', creator, { contractor_id: 'v', replaces_id: id });
  assert.equal((await replace('stale')).status, 409);
  const response = await replace('old');
  assert.equal(response.status, 201, await response.clone().text());
  const { workOrderId } = await response.json();
  const competing = await createRfqWithInvitations(db, manager, {
    requestId: 'r',
    dueDate: null,
    thresholdMinor: null,
    contractorIds: ['v'],
  });
  assert.equal(competing.ok, false);
  if (!competing.ok) assert.equal(competing.code, 'conflict');
  assert.equal((await replace('old')).status, 409);
  assert.equal(
    (await db.execute("SELECT status FROM work_orders WHERE id='old'")).rows[0].status,
    'CONTRACTOR_REJECTED',
  );
  assert.equal((await post(assign, 'r', creator, { work_order_id: workOrderId })).status, 403);
  assert.equal((await post(assign, 'r', manager, { work_order_id: workOrderId })).status, 201);
});

test('Maintenance activation and allocation check schedule setup and independence', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO pm_schedules(id,org_id,name,station_id,status,created_by) VALUES('p','o','Inspect','s','PAUSED','creator');
 INSERT INTO pm_occurrences(id,org_id,pm_schedule_id,due_date) VALUES('visit','o','p','2026-12-01');`);
  assert.equal((await allocateOccurrence(db, manager, 'visit')).ok, false);
  assert.equal((await setScheduleStatus(db, manager, 'p', 'ACTIVE')).ok, false);
  await db.execute("UPDATE pm_schedules SET assigned_contractor_id='v'");
  assert.equal(
    (await setScheduleStatus(db, { ...manager, userId: 'creator' }, 'p', 'ACTIVE')).ok,
    false,
  );
  assert.equal((await setScheduleStatus(db, manager, 'p', 'ACTIVE')).ok, true);
  const policy = await loadPolicy(db, 'o');
  assert.equal(
    (await readTask(db, 'o', 'pm_occurrence', 'visit', policy))?.permission,
    'pm.allocate',
  );
  await db.execute('UPDATE pm_schedules SET assigned_contractor_id=NULL');
  assert.equal((await readTask(db, 'o', 'pm_occurrence', 'visit', policy))?.permission, 'pm.edit');
  assert.equal((await allocateOccurrence(db, manager, 'visit')).ok, false);
});

test('Monitoring is scoped, opt-in, and sends once per overdue stage and escalation', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO user_roles(user_id,role_id) SELECT 'manager',id FROM roles WHERE code='ENGINEERING_MANAGER';
 INSERT INTO work_orders(id,org_id,wo_no,station_id,created_by,contractor_id,status,updated_at)
 VALUES ('w','o','WO-01','s','creator','v','CONTRACTOR_ACCEPTED','2026-01-01T00:00:00Z');`);
  const now = Date.parse('2026-01-01T01:01Z');
  assert.equal(await scanWorkflowAlerts(db, now), 0);
  const policy = { enabled: true, hours: { work_order: 1 }, escalationHours: 2 };
  await savePolicy(db, 'o', 'manager', policy);
  assert.equal((await loadTasks(db, 'x', kinds, policy)).length, 0);
  const [task] = await loadTasks(db, 'o', kinds, policy);
  assert.equal(task.owner, 'Demo Services');
  assert.equal(task.due, '2026-01-01T01:00:00.000Z');
  assert.equal(await scanWorkflowAlerts(db, now), 1);
  assert.equal(await scanWorkflowAlerts(db, now), 0);
  assert.equal(await scanWorkflowAlerts(db, now + 7200000), 1);
  assert.equal(await scanWorkflowAlerts(db, now + 7200000), 0);
  const rows = (await db.execute("SELECT * FROM notifications WHERE entity_id='w'")).rows;
  for (const row of rows) assert.match(String(row.body), /Due 2026-01-01 04:00 EAT/);
  assert.ok(
    rows.some((r) => r.recipient_contractor_id === 'v' && r.template_key === 'workflow.reminder'),
  );
  assert.ok(
    rows.some((r) => r.recipient_user_id === 'manager' && r.template_key === 'workflow.escalation'),
  );
  await db.execute("UPDATE work_orders SET status='CANCELLED'");
  assert.equal((await loadTasks(db, 'o', kinds, policy)).length, 0);
});

test('An independent bill reviewer is required, but the L3 approver can record payment', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO bills(id,org_id,bill_no,contractor_id,total_minor,status) VALUES('b','o','B01','v',1000,'APPROVED_READY_FOR_PAYMENT');
 INSERT INTO bill_approvals(org_id,bill_id,level,approver_id,decision) VALUES('o','b',3,'manager','APPROVED');`);
  assert.equal((await billEligibility(db, 'o', 'b', 'manager')).ok, false);
  assert.equal((await billEligibility(db, 'o', 'b', 'creator')).ok, true);
  const actor = { ...manager, perms: ['payment.record', 'payment.view', 'bill.view'] };
  assert.equal((await listReadyBills(db, 'o', 'manager')).length, 1);
  assert.equal((await getPendingNavigationCounts(db, actor, '2026-01-01')).payments, 1);
  assert.equal(
    (
      await recordPayment(db, actor, {
        billId: 'b',
        amountMinor: 1000,
        reference: 'REF',
        method: 'Cash',
        paidAt: null,
      })
    ).ok,
    true,
  );
  assert.equal((await listReadyBills(db, 'o', 'manager')).length, 0);
  assert.equal((await getPendingNavigationCounts(db, actor, '2026-01-01')).payments ?? 0, 0);
});

test('RFQ reminders require release authority and an outstanding invitation and are throttled', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status) VALUES ('r','o','SR-01','s','station','Pump','ACCEPTED');
 INSERT INTO rfqs(id,org_id,rfq_no,request_id,created_by,status,currency,released_at) VALUES('q','o','Q1','r','creator','OPEN','KES','2026-01-01');
 INSERT INTO rfq_invitations(org_id,rfq_id,contractor_id) VALUES('o','q','v');`);
  const body = { contractor_id: 'v' };
  const actor = { ...manager, perms: ['rfq.view', 'rfq.release'] };
  assert.equal((await post(inviteReminder, 'q', manager, body)).status, 403);
  assert.equal((await post(inviteReminder, 'q', actor, body)).status, 200);
  assert.equal((await post(inviteReminder, 'q', actor, body)).status, 409);
  await db.execute("UPDATE rfq_invitations SET status='DECLINED'");
  assert.equal((await (await post(inviteReminder, 'q', actor, body)).json()).error, 'responded');
});

test('Review queues exclude submitters and earlier approvers at each level', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO work_orders(id,org_id,wo_no,station_id,created_by,contractor_id,status) VALUES ('w','o','WO-01','s','creator','v','CLOSED');
 INSERT INTO work_costs(id,org_id,work_order_id,contractor_id,status,current_level) VALUES ('c','o','w','v','PENDING_L1',1);
 INSERT INTO bills(id,org_id,bill_no,contractor_id,total_minor,status,current_level) VALUES('b','o','B01','v',1000,'PENDING_L3_FC',3);
 INSERT INTO bill_approvals(org_id,bill_id,level,approver_id,decision) VALUES('o','b',1,'manager','APPROVED');
 INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id) VALUES('o','manager','cost.submit','work_cost','c');`);
  assert.equal((await listPendingCosts(db, 'o', 1, 'manager')).length, 0);
  assert.equal((await listPendingCosts(db, 'o', 1, 'creator')).length, 1);
  assert.equal((await listPendingBills(db, 'o', 3, 'manager')).length, 0);
  assert.equal((await listPendingBills(db, 'o', 3, 'creator')).length, 1);
});

test('Only authorised staff can enable a validated reminder policy', async (t) => {
  const db = await setup(t);
  const rules = { enabled: 'on', delay: '3', rfq: '2' };
  const admin = { ...manager, perms: ['slas.manage', 'slas.view'] };
  assert.equal((await post(configureAlerts, '', manager, rules)).status, 403);
  assert.equal((await post(configureAlerts, '', admin, { ...rules, rfq: '-1' })).status, 422);
  assert.equal((await post(configureAlerts, '', admin, rules)).status, 200);
  assert.deepEqual(await loadPolicy(db, 'o'), {
    enabled: true,
    escalationHours: 3,
    hours: { rfq: 2 },
  });
  assert.equal((await loadPolicy(db, 'x')).enabled, false);
});

test('A paused schedule routes to setup after an asset moves, then to an independent manager', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO assets(id,org_id,tag,name,station_id) VALUES('a','o','Tag','Pump','b');
 INSERT INTO pm_schedules(id,org_id,name,station_id,status,asset_id,created_by,assigned_contractor_id) VALUES('p','o','Inspect','s','PAUSED','a','creator','v');
 INSERT INTO pm_occurrences(id,org_id,pm_schedule_id,due_date) VALUES('visit','o','p','2026-12-01');`);
  const policy = await loadPolicy(db, 'o');
  const [task] = await loadTasks(db, 'o', kinds, policy);
  assert.equal(task.permission, 'pm.edit');
  assert.equal((await setScheduleStatus(db, manager, 'p', 'ACTIVE')).ok, false);
  await db.execute("UPDATE pm_schedules SET station_id='b'");
  const [review] = await loadTasks(db, 'o', kinds, policy);
  assert.equal(review.permission, 'pm.activate');
  assert.equal(review.except, 'creator');
  assert.equal((await setScheduleStatus(db, manager, 'p', 'ACTIVE')).ok, true);
  assert.equal((await allocateOccurrence(db, manager, 'visit')).ok, true);
  assert.equal((await allocateOccurrence(db, manager, 'visit')).ok, false);
});

test('Plain stages and EAT date-only deadlines preserve the stored values', () => {
  const draft = { status: 'OPEN', submittedAt: null, releasedAt: null };
  assert.equal(rfqStage(draft, 0), 'Draft');
  assert.equal(rfqStage({ ...draft, submittedAt: '2026-01-01' }, 0), 'Awaiting release');
  const released = { ...draft, releasedAt: '2026-01-02' };
  assert.equal(rfqStage(released, 0), 'Awaiting quotations');
  assert.equal(rfqStage(released, 1), 'Ready for evaluation');
  assert.equal(label('PENDING_L3_FC'), 'Awaiting finance approval');
  assert.equal(dueTime('2026-12-01'), '2026-12-01T20:59:59.000Z');
  const code = causeCode({
    message: 'The physical serial number does not match the asset register.',
    code: 'invalid',
  });
  assert.equal(failure(code, 'Check the tag.'), 'The physical serial number does not match the asset register.');
  assert.equal(failure('untrusted', 'Check the tag.'), 'Check the tag.');
});

test('Only outstanding invitees receive automatic RFQ reminders, without exposing other vendors', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO contractors(id,org_id,name,is_prequalified) VALUES('other','o','Other supplier',1);
 INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status) VALUES ('r','o','SR-01','s','station','Pump','ACCEPTED');
 INSERT INTO rfqs(id,org_id,rfq_no,request_id,created_by,status,currency,released_at,due_date) VALUES('q','o','Q1','r','creator','OPEN','KES','2026-01-01','2026-01-02');
 INSERT INTO rfq_invitations(org_id,rfq_id,contractor_id,status) VALUES('o','q','v','INVITED'),('o','q','other','DECLINED');`);
  await savePolicy(db, 'o', 'manager', { enabled: true, hours: { rfq: 24 }, escalationHours: 4 });
  assert.equal(await scanWorkflowAlerts(db, Date.parse('2026-01-02T21:30Z')), 1);
  const rows = (
    await db.execute("SELECT recipient_contractor_id,body FROM notifications WHERE entity_id='q'")
  ).rows;
  assert.deepEqual(
    rows.map((row) => row.recipient_contractor_id),
    ['v'],
  );
  assert.doesNotMatch(String(rows[0].body), /Other supplier/);
});

test('A missing location manager never broadcasts closure reminders to other stations', async (t) => {
  const db = await setup(t);
  await db.executeMultiple(`
 INSERT INTO user_roles(user_id,role_id) SELECT 'station',id FROM roles WHERE code='STATION_MANAGER';
 INSERT INTO user_roles(user_id,role_id) SELECT 'manager',id FROM roles WHERE code='ENGINEERING_MANAGER';
 INSERT INTO work_orders(id,org_id,wo_no,station_id,created_by,contractor_id,status,updated_at)
 VALUES ('w','o','WO-01','b','creator','v','WORK_DONE_PENDING_CONFIRM','2026-01-01T00:00:00Z');`);
  await savePolicy(db, 'o', 'manager', {
    enabled: true,
    hours: { work_order: 1 },
    escalationHours: 2,
  });
  assert.equal(await scanWorkflowAlerts(db, Date.parse('2026-01-01T01:30Z')), 1);
  const rows = (await db.execute("SELECT recipient_user_id FROM notifications WHERE entity_id='w'"))
    .rows;
  assert.deepEqual(
    rows.map((row) => row.recipient_user_id),
    ['manager'],
  );
});

test('Cancelling restores an assigned request only after the last live order ends', async t => {
  const db = await setup(t);
  await db.executeMultiple(`
    INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status)
      VALUES ('r','o','SR-01','s','station','Pump','ASSIGNED');
    INSERT INTO work_orders(id,org_id,wo_no,request_id,station_id,contractor_id,status,created_by)
      VALUES ('a','o','WO-1','r','s','v','CONTRACTOR_ACCEPTED','creator'),
             ('b','o','WO-2','r','s','v','CONTRACTOR_NOTIFIED','creator');`);
  const actor = {...manager, perms:['workorder.cancel','workorder.create','requests.view']};
  const cancel = (id:string) => applyTransition(db,actor,id,'cancel',{reason:'Review scope'});
  const status = async () => (await db.execute('SELECT status FROM service_requests')).rows[0].status;
  assert.equal((await cancel('a')).ok,true);
  assert.equal(await status(),'ASSIGNED');
  assert.equal((await cancel('b')).ok,true);
  assert.equal(await status(),'ACCEPTED');
  assert.equal((await cancel('b')).ok,false);
  const actions = await getPendingActions(db,actor,'2026-12-01');
  assert.equal(actions[0].href,'/requests/r');
  assert.equal(actions[0].task?.status,'Accepted');
  assert.equal((await db.execute("SELECT COUNT(*) n FROM work_orders WHERE status='CANCELLED'")).rows[0].n,2);
});

test('A declined or cancelled current maintenance visit can be recovered without losing history', async t => {
  const db = await setup(t);
  await db.executeMultiple(`
    INSERT INTO pm_schedules(id,org_id,name,station_id,status,created_by,assigned_contractor_id,next_due_date)
      VALUES('p','o','Inspection','s','ACTIVE','creator','v','2026-12-01');
    INSERT INTO pm_occurrences(id,org_id,pm_schedule_id,due_date) VALUES('visit','o','p','2026-12-01');`);
  const actor = {...manager, perms:['workorder.cancel','pm.view','pm.edit','pm.allocate']};
  const allocate = () => allocateOccurrence(db, actor, 'visit');
  const actions = () => getPendingActions(db, actor,'2026-12-02');
  const first = await allocate();
  assert.ok(first.ok);
  const scan = () => evaluateOccurrence(db,'o','2026-11-30','2026-11-30T12:00:00Z',
    {id:'p',name:'Inspection',isAutomated:true,assignedContractorId:'v',stationId:'s',nextDueDate:'2026-12-01'},
    {id:'visit',status:'SCHEDULED',dueDate:'2026-12-01',notified1mAt:null,notified2wAt:null},
    true,{contractorId:'v',userIds:['manager']});
  assert.deepEqual(await scan(), {fired1m:false,fired2w:false,missed:false});
  assert.ok((await applyTransition(db,actor,first.workOrderId,'cancel',{reason:'Wrong scope'})).ok);
  assert.equal((await actions())[0].action,'Allocate maintenance');
  const second = await allocate();
  assert.ok(second.ok);
  const vendor = {...actor, userId:'vendor',perms:['workorder.accept']};
  assert.ok((await applyTransition(db,vendor,second.workOrderId,'contractor_reject',{reason:'Unavailable'})).ok);
  assert.match((await actions())[0].task!.action,/declined/);
  assert.equal((await allocate()).ok,false);
  assert.equal((await scan()).fired2w,true);
  assert.equal((await db.execute("SELECT COUNT(*) n FROM notifications WHERE entity_id='visit' AND recipient_contractor_id='v'")).rows[0].n,0);
  assert.ok((await setScheduleStatus(db,manager,'p','PAUSED')).ok);
  assert.equal((await setScheduleStatus(db,manager,'p','ACTIVE')).ok,false);
  await db.executeMultiple(`
    INSERT INTO contractors(id,org_id,name,is_prequalified) VALUES('other','o','Other supplier',1);
    UPDATE pm_schedules SET assigned_contractor_id='other';
    UPDATE pm_occurrences SET status='MISSED';`);
  assert.ok((await setScheduleStatus(db,manager,'p','ACTIVE')).ok);
  assert.equal((await actions())[0].action,'Allocate maintenance');
  assert.ok((await allocate()).ok);
  assert.equal((await allocate()).ok,false);
  assert.equal((await db.execute('SELECT COUNT(*) n FROM work_orders')).rows[0].n,3);
  assert.equal((await db.execute('SELECT due_date FROM pm_occurrences')).rows[0].due_date,'2026-12-01');
});

test('An invitation in personal tasks cannot show other bidders or internal RFQ evaluation', async t => {
  const db = await setup(t);
  await db.executeMultiple(`
    INSERT INTO contractors(id,org_id,name,is_prequalified) VALUES('other','o','Other supplier',1);
    INSERT INTO service_requests(id,org_id,request_no,station_id,raised_by,issue,status) VALUES ('r','o','SR-01','s','station','Pump','ACCEPTED');
    INSERT INTO rfqs(id,org_id,rfq_no,request_id,created_by,status,currency,released_at,due_date) VALUES('q','o','Q1','r','creator','OPEN','KES','2026-01-01','2026-01-02');
    INSERT INTO rfq_invitations(org_id,rfq_id,contractor_id,status) VALUES('o','q','v','INVITED'),('o','q','other','INVITED');`);
  const vendor = {...manager, userId:'vendor',roles:['CONTRACTOR'],perms:['quotes.view','quotes.submit']};
  const actions = await getPendingActions(db, vendor, '2026-01-01');
  assert.equal(actions.length,1);
  assert.equal(actions[0].task?.due,'2026-01-02T20:59:59.000Z');
  assert.equal(actions[0].task?.owner,'Your company');
  assert.doesNotMatch(JSON.stringify(actions),/Other supplier/);
});

test('Nairobi midnight matches displayed report times, filters and exports', async (t) => {
  const db = await setup(t);
  await db.execute(`INSERT INTO work_orders(org_id,wo_no,station_id,created_by,created_at) VALUES
    ('o','PREVIOUS','s','creator','2026-12-31T20:59:59Z'),
    ('o','MIDNIGHT','s','creator','2026-12-31T21:00:00Z'),
    ('o','LAST','s','creator','2027-01-01T20:59:59Z'),
    ('o','NEXT','s','creator','2027-01-01T21:00:00Z')`);
  const report = REPORTS.find((r) => r.id === 'work_orders')!;
  const dates = parseReportDates('2027-01-01', '2027-01-01')!;
  const load = (query: string) => reportResults(
    db, 'o', report, dates, 50, reportFilters(report, new URLSearchParams(query))!,
  );
  const result = await load('');
  assert.deepEqual(result.rows.map(row => row[0]), ['LAST', 'MIDNIGHT']);
  assert.ok(result.rows[1].includes('2027-01-01 00:00:00 EAT'));
  assert.equal((await load('filter.created_at=2027-01-01+00:00:00+EAT')).count, 1);
  assert.equal((await load('q=23:59:59+EAT')).count, 1);
  assert.equal(historyTime('2026-12-31T21:00:00Z')?.localIso, '2027-01-01T00:00:00.000+03:00');
  for (const format of ['csv', 'xlsx', 'pdf', 'docx']) {
    const res = await download({
      request: new Request(
        'https://demo.test/api/reports/export?report=work_orders&from=2027-01-01&to=2027-01-01&format=' + format,
      ),
      locals: { engr: manager },
    } as Parameters<typeof download>[0]);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /2027-01-01 00:00:00 EAT/);
    assert.doesNotMatch(text, /UTC|PREVIOUS|NEXT|T21:00:00Z/);
  }
});
