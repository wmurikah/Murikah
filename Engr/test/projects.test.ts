import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createClient, type Client } from '@libsql/client';
import { runMigrations } from '../db/migrate.ts';
import { loadUserAuth } from '../src/lib/engr/auth/rbac.ts';
import {
  projects,
  tasks,
  choices,
  relatedTasks,
  canReadFile,
  permissions,
  events,
  type Actor,
} from '../src/lib/engr/projects/read.ts';
import { ledger } from '../src/lib/engr/projects/ledger.ts';
import { projectActions } from '../src/lib/engr/projects/actions.ts';
import { changeProject } from '../src/lib/engr/projects/write.ts';

async function fixture(db: Client) {
  await runMigrations(db);
  const roles = {
    manager: 'ENGINEERING_MANAGER',
    pm: 'ENGINEER',
    engineer: 'ENGINEER',
    field: 'INTERNAL_TECHNICIAN',
    station: 'STATION_MANAGER',
    vendor: 'CONTRACTOR',
    tech: 'TECHNICIAN',
    finance: 'FINANCIAL_CONTROLLER',
    viewer: 'VIEWER',
    other: 'ENGINEER',
    owner: 'OWNER',
  };
  const people: Record<string, Actor> = {};
  await db.execute(
    "INSERT INTO organisations (id,name,slug) VALUES ('o','Hass Group','hass'),('x','Other','other')",
  );
  for (const [userId, code] of Object.entries(roles)) {
    await db.execute({
      sql: "INSERT INTO users(id,org_id,full_name,email) VALUES(?,'o',?,?)",
      args: [userId, userId, userId + '@example.test'],
    });
    await db.execute({
      sql: 'INSERT INTO user_roles(user_id,role_id) SELECT ?,id FROM roles WHERE org_id IS NULL AND code=?',
      args: [userId, code],
    });
    people[userId] = { userId, orgId: 'o', ...(await loadUserAuth(db, 'o', userId)) };
  }
  await db.executeMultiple(`
 INSERT INTO stations(id,org_id,name,code,station_manager_id) VALUES ('s','o','Green Park','GP','station');
 INSERT INTO contractors(id,org_id,name,portal_user_id,is_prequalified) VALUES ('v','o','Delta Electrical','vendor',1);
 INSERT INTO technicians(id,org_id,contractor_id,full_name,portal_user_id) VALUES ('t','o','v','Technician','tech');
 INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,technician_id,created_by,status) VALUES ('w','o','WO-2026-0021','s','v','t','engineer','CREATED');`);
  return people;
}
const create = {
  action: 'create',
  name: 'Standby generator upgrade',
  manager: 'pm',
  start: '2026-12-01',
  end: '2026-12-31',
  station: 's',
  delivery: 'Mixed',
  budget: '12000',
};
const first = {
  owner: 'engineer',
  worker: 'field',
  name: 'Inspect the generator',
  start: '2026-12-02',
  end: '2026-12-05',
};
const second = {
  owner: 'engineer',
  vendor: 'v',
  name: 'Install transfer switch',
  start: '2026-12-06',
  end: '2026-12-14',
};
function database() {
  const dir = mkdtempSync(join(tmpdir(), 'engr-projects-'));
  const db = createClient({ url: 'file:' + join(dir, 'test.db') });
  return {
    db,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
test('Mixed delivery from appointment through independent closure and payment reconciliation', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  await assert.rejects(changeProject(db, a.pm, create), { code: 'denied' });
  const project = await changeProject(db, a.manager, create);
  const read = async () => (await projects(db, a.manager, project))[0];
  const change = async (
    who: string,
    action: string,
    params: Record<string, string> = {},
    deps: string[] = [],
    file = false,
  ) =>
    changeProject(
      db,
      a[who],
      { project, version: String((await read()).version), action, ...params },
      file
        ? {
            name: 'report.pdf',
            mime: 'application/pdf',
            kind: 'DOCUMENT',
            data: new ArrayBuffer(15),
          }
        : null,
      deps,
    );
  assert.equal((await projects(db, a.other)).length, 0);
  assert.equal((await projects(db, { ...a.manager, orgId: 'x' })).length, 0);
  assert.equal((await projects(db, a.viewer)).length, 1);
  assert.equal(permissions(a.finance, await read()).financial, true);
  assert.equal((await choices(db, await read()))[3].length, 1);
  await assert.rejects(change('pm', 'addMember', { member: 'field', duty: 'Engineer' }), {
    code: 'denied',
  });
  await change('manager', 'addMember', { member: 'field', duty: 'Internal technician' });
  await change('manager', 'addMember', { member: 'engineer', duty: 'Engineer' });
  await assert.rejects(change('manager', 'pause', { version: '1', note: 'hold' }), {
    code: 'stale',
  });
  await change('pm', 'task', first);
  const task = (await tasks(db, a.field, project))[0].id;
  await assert.rejects(change('pm', 'task', { ...second, start: first.end }, [task]), {
    code: 'dates',
  });
  await change('pm', 'task', second, [task]);
  const external = (await tasks(db, a.pm, project))[1].id;
  assert.equal((await tasks(db, a.field, project)).length, 1);
  assert.equal((await tasks(db, a.other, project)).length, 0);
  assert.equal((await projectActions(db, a.field))[0].action, 'Update work');
  await assert.rejects(change('pm', 'link', { task: external, order: 'w' }), { code: 'denied' });
  await change('manager', 'pause', { note: 'Safety check' });
  await assert.rejects(change('field', 'finish', { task, note: 'Early' }), { code: 'denied' });
  await change('manager', 'resume', { note: 'Ready' });
  await change('field', 'cost', { task, name: 'Parts', amount: '12.50' });
  const cost = (await ledger(db, await read())).internal[0].id;
  await change('manager', 'approveCost', { cost });
  await change('field', 'finish', { task, note: 'Inspected', minutes: '45' }, [], true);
  assert.equal(await canReadFile(db, a.engineer, 'project_task', task), true);
  assert.equal(await canReadFile(db, a.other, 'project_task', task), false);
  await change('engineer', 'rework', { task, note: 'Check oil' });
  await change('field', 'finish', { task, note: 'Oil checked' });
  await change('engineer', 'inspect', { task, note: 'OK' });
  await assert.rejects(change('field', 'accept', { task }), { code: 'denied' });
  await change('pm', 'accept', { task, note: 'Verified' });
  await change('engineer', 'link', { task: external, order: 'w' });
  assert.equal((await projects(db, a.vendor)).length, 0);
  await db.execute("UPDATE work_orders SET status='TECH_ASSIGNED'");
  for (const role of ['tech', 'vendor']) {
    assert.equal((await projects(db, a[role])).length, 1);
    assert.deepEqual(
      (await tasks(db, a[role], project)).map((t) => t.id),
      [external],
    );
    assert.equal(await canReadFile(db, a[role], 'project_task', task), false);
    await assert.rejects(change(role, 'inspect', { task: external, note: 'test' }), {
      code: 'denied',
    });
  }
  assert.equal((await relatedTasks(db, a.other, 'order', 'w')).length, 0);
  assert.equal((await relatedTasks(db, a.vendor, 'order', 'w'))[0].id, external);
  await db.execute("UPDATE work_orders SET status='CLOSED'");
  await change('engineer', 'inspect', { task: external, note: 'Switch tested' });
  await change('pm', 'accept', { task: external, note: 'OK' });
  await assert.rejects(change('pm', 'submit', { note: 'Done' }), { code: 'handover' });
  await db.executeMultiple(`INSERT INTO work_costs(id,org_id,contractor_id,work_order_id,total_minor,status) VALUES ('c','o','v','w',25000,'APPROVED');
 INSERT INTO bills(id,org_id,contractor_id,bill_no,total_minor,status) VALUES('b','o','v','B-1',25000,'PAID');
 INSERT INTO bill_costs(org_id,bill_id,cost_id,amount_minor) VALUES('o','b','c',25000);`);
  assert.equal((await ledger(db, await read())).approved, 26250);
  await assert.rejects(change('pm', 'submit', { note: 'Done' }), { code: 'handover' });
  await db.execute(
    "INSERT INTO payments(id,org_id,bill_id,amount_minor) VALUES ('pay','o','b',25000)",
  );
  await change('pm', 'submit', { note: 'Site ready' });
  assert.equal((await projectActions(db, a.station))[0].action, 'Review site');
  await change('station', 'return', { note: 'Provide handover pack' });
  await change('pm', 'submit', { note: 'Pack attached' }, [], true);
  await change('station', 'site', { note: 'Site accepted' });
  await assert.rejects(change('manager', 'close', { note: 'OK' }), { code: 'handover' });
  await change('manager', 'close', { note: 'Verified', confirm: 'yes' });
  const p = await read();
  assert.equal(p.state, 'Complete');
  assert.equal((await events(db, p)).length, p.version);
  assert.equal(
    (await db.execute("SELECT count(*) n FROM audit_logs WHERE entity_type='project'")).rows[0].n,
    p.version,
  );
  assert.ok(
    (await db.execute("SELECT id FROM notifications WHERE entity_type='project'")).rows.length,
  );
  assert.equal((await db.execute('PRAGMA foreign_key_check')).rows.length, 0);
});

test('Turso Web 013 fails on missing prerequisites, preserves earlier history and matches the migration runner', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const read = (name: string) =>
    readFileSync(new URL('../db/turso-web/' + name + '.sql', import.meta.url), 'utf8');
  const check = read('16_check_projects');
  const install = read('17_apply_projects');
  const result = async () => (await db.execute(check)).rows[0].result;
  await runMigrations(db);
  assert.equal(await result(), 'INSTALLED');
  await db.executeMultiple(`DELETE FROM schema_migrations WHERE id IN ('008','013');
 DELETE FROM roles WHERE code='INTERNAL_TECHNICIAN';
 DROP TABLE project_events; DROP TABLE project_internal_costs; DROP TABLE project_dependencies;
 DROP TABLE project_tasks; DROP TABLE project_members; DROP TABLE projects;`);
  assert.equal(await result(), 'READY');
  await db.execute('ALTER TABLE attachments RENAME COLUMN file_content TO missing_blob');
  assert.match(String(await result()), /^STOP/);
  await assert.rejects(db.executeMultiple(install));
  assert.equal(
    (await db.execute("SELECT id FROM schema_migrations WHERE id='013'")).rows.length,
    0,
  );
  await db.execute('ALTER TABLE attachments RENAME COLUMN missing_blob TO file_content');
  await db.executeMultiple(install);
  await db.executeMultiple(install);
  assert.equal(await result(), 'INSTALLED');
  assert.equal(
    (await db.execute("SELECT id FROM schema_migrations WHERE id='008'")).rows.length,
    0,
  );
  assert.ok((await runMigrations(db)).alreadyApplied.includes('013'));
});

test('Internal-only delivery, location and asset scope, approval separation and returns', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  await db.executeMultiple(`
 INSERT INTO stations(id,org_id,name,code) VALUES('n','o','North','N');
 INSERT INTO assets(id,org_id,station_id,tag,name) VALUES('a','o','s','GA','Pump'),('n','o','n','NA','Other');
 INSERT INTO service_requests(id,org_id,station_id,request_no,raised_by,asset_id,issue) VALUES('req','o','s','SR-1','station','a','Inspect');`);
  const project = await changeProject(db, a.manager, {
    ...create,
    delivery: 'Internal',
    manager: 'manager',
  });
  const read = async () => (await projects(db, a.manager, project))[0];
  const change = async (who: string, action: string, params: Record<string, string> = {}) =>
    changeProject(db, a[who], {
      project,
      version: String((await read()).version),
      action,
      ...params,
    });
  await change('manager', 'addMember', { member: 'engineer', duty: 'Engineer' });
  await change('manager', 'addMember', { member: 'field', duty: 'Internal technician' });
  await assert.rejects(change('manager', 'task', { ...first, asset: 'n' }), { code: 'site' });
  await assert.rejects(change('manager', 'task', second), { code: 'invalid' });
  await change('manager', 'task', { ...first, asset: 'a', request: 'req' });
  const task = (await relatedTasks(db, a.engineer, 'request', 'req'))[0].id;
  await assert.rejects(change('manager', 'removeMember', { member: 'field', note: 'left' }), {
    code: 'assigned',
  });
  await change('manager', 'cost', { task, name: 'Labour', amount: '100' });
  const cost = (await ledger(db, await read())).internal[0].id;
  await assert.rejects(change('manager', 'approveCost', { cost }), { code: 'independent' });
  await change('owner', 'rejectCost', { cost, note: 'Wrong rate' });
  await change('field', 'finish', { task, note: 'Checked' });
  await change('engineer', 'inspect', { task, note: 'OK' });
  await change('manager', 'accept', { task, note: 'OK' });
  await change('manager', 'submit', { note: 'Ready' });
  await change('station', 'site');
  await assert.rejects(change('manager', 'close', { note: 'OK', confirm: 'yes' }), {
    code: 'independent',
  });
  await change('owner', 'close', { note: 'OK', confirm: 'yes' });
  assert.equal((await read()).state, 'Complete');
});

test('Contractor delivery respects release, qualification, replacement and unique order links', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  const project = await changeProject(db, a.manager, { ...create, delivery: 'Contractor' });
  const change = async (who: string, action: string, params: Record<string, string> = {}) =>
    changeProject(db, a[who], {
      project,
      version: String((await projects(db, a.manager, project))[0].version),
      action,
      ...params,
    });
  await change('manager', 'addMember', { member: 'engineer', duty: 'Engineer' });
  await assert.rejects(change('pm', 'task', first), { code: 'invalid' });
  await change('pm', 'task', second);
  await change('pm', 'task', { ...second, name: 'Install panel' });
  const [one, two] = await tasks(db, a.pm, project);
  const link = { task: one.id, order: 'w' };
  await db.execute('UPDATE contractors SET is_prequalified=0');
  await assert.rejects(change('pm', 'link', link), { code: 'order' });
  await db.execute('UPDATE contractors SET is_prequalified=1');
  await change('pm', 'link', link);
  await assert.rejects(change('pm', 'link', { ...link, task: two.id }), { code: 'duplicate' });
  await db.executeMultiple(`UPDATE work_orders SET status='CONTRACTOR_REJECTED';
 INSERT INTO work_orders(id,org_id,wo_no,station_id,contractor_id,created_by,status) VALUES ('w2','o','WO-2026-0022','s','v','manager','CONTRACTOR_NOTIFIED');`);
  await change('pm', 'link', { task: one.id, order: 'w2' });
  assert.equal((await tasks(db, a.vendor, project))[0].order_id, 'w2');
  assert.equal((await tasks(db, a.tech, project)).length, 0);
  assert.equal(
    (await db.execute("SELECT status FROM work_orders WHERE id='w'")).rows[0].status,
    'CONTRACTOR_REJECTED',
  );
  assert.equal(
    (await events(db, (await projects(db, a.pm, project))[0])).filter(
      (e) => e.event === 'Work order linked',
    ).length,
    2,
  );
});
