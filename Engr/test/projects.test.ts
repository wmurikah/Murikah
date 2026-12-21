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
  projectRoleChoices,
  members,
  tasks,
  choices,
  relatedTasks,
  projectWorkIds,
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
  assert.doesNotMatch(install, /\b(?:BEGIN|COMMIT|END|ROLLBACK)\b/i);
  const statements = install
    .replace(/^--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const apply = () => db.batch(statements, 'write');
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
  await assert.rejects(apply());
  assert.equal(
    (await db.execute("SELECT id FROM schema_migrations WHERE id='013'")).rows.length,
    0,
  );
  await db.execute('ALTER TABLE attachments RENAME COLUMN missing_blob TO file_content');
  // A later error must also undo the new migration record and all DDL.
  await assert.rejects(db.batch([...statements, 'SELECT * FROM missing_after_install'], 'write'));
  assert.equal(await result(), 'READY');
  await apply();
  await apply();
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
  assert.deepEqual(
    [...(await projectWorkIds(db, 'o', 'request', [{ id: 'req' }, { id: 'unlinked' }]))],
    ['req'],
  );
  assert.equal((await projectWorkIds(db, 'x', 'request', [{ id: 'req' }])).size, 0);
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
  assert.deepEqual([...(await projectWorkIds(db, 'o', 'order', [{ id: 'w' }]))], ['w']);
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

test('One practice project per organisation assigns eligible staff without alerts or operational links', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  const sample = { action: 'sample', station: 's' };
  await assert.rejects(changeProject(db, a.engineer, sample), { code: 'denied' });
  await assert.rejects(changeProject(db, { ...a.manager, orgId: 'x' }, sample), { code: 'site' });
  await db.execute(
    "UPDATE users SET deleted_at='2025-01-01' WHERE id IN ('other','owner','manager','field')",
  );
  await assert.rejects(changeProject(db, a.owner, sample), { code: 'sampleTeam' });
  assert.equal((await projects(db, a.manager)).length, 0);
  await db.execute("UPDATE users SET deleted_at=NULL WHERE id IN ('manager','field')");
  const project = await changeProject(db, a.manager, sample);
  assert.equal(await changeProject(db, a.manager, sample), project);
  const read = async () => (await projects(db, a.manager, project))[0];
  const p = await read();
  assert.equal(p.project_no, 'DEMO-001');
  const items = await tasks(db, a.manager, project);
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((t) => t.blocked),
    [0, 0, 0, 1, 1, 1],
  );
  for (const t of items) {
    assert.equal(new Set([p.manager_id, t.owner_id, t.worker_id]).size, 3);
    assert.ok(['manager', 'engineer', 'pm'].includes(t.owner_id));
    assert.equal(t.worker_id, 'field');
    assert.equal(t.order_id, null);
  }
  assert.equal((await projects(db, a.vendor)).length, 0);
  const change = async (who: string, action: string, fields: Record<string, string>) =>
    changeProject(db, a[who], {
      action,
      project,
      version: String((await read()).version),
      ...fields,
    });
  const task = items[0].id;
  await assert.rejects(
    change('manager', 'task', { ...first, owner: items[0].owner_id, request: 'real' }),
    { code: 'sampleScope' },
  );
  await assert.rejects(change('manager', 'link', { task, order: 'w' }), { code: 'sampleScope' });
  await change('field', 'cost', { task, name: 'Training', amount: '10' });
  await change('field', 'update', { task, note: 'Site checked', progress: '40' });
  for (const who of Object.values(a)) assert.deepEqual(await projectActions(db, who), []);
  assert.equal(
    (await db.execute("SELECT id FROM notifications WHERE entity_type='project'")).rows.length,
    0,
  );
  assert.equal((await db.execute('SELECT id FROM work_orders')).rows.length, 1);
  assert.equal((await db.execute('SELECT id FROM users')).rows.length, Object.keys(a).length);
  assert.equal((await db.execute('PRAGMA foreign_key_check')).rows.length, 0);
});

test('Editable project scope, schedule and pending costs stay permission and version checked', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  const project = await changeProject(db, a.manager, create);
  const read = async () => (await projects(db, a.manager, project))[0];
  const change = async (who: string, action: string, fields: Record<string, string>) =>
    changeProject(db, a[who], {
      ...fields,
      action,
      project,
      version: String((await read()).version),
    });
  await db.execute("INSERT INTO stations(id,org_id,name,code) VALUES ('n','o','North','N')");
  const details = {
    ...create,
    name: 'Refurbishment',
    budget: '32000',
    delivery: 'Internal',
    station: 'n',
    note: 'Rescheduled',
  };
  await assert.rejects(change('pm', 'settings', details), { code: 'denied' });
  await change('manager', 'settings', details);
  assert.equal((await read()).station_id, 'n');
  assert.equal((await read()).budget_minor, 3200000);
  await change('manager', 'addMember', { member: 'engineer', duty: 'Engineer' });
  await change('manager', 'addMember', { member: 'field', duty: 'Internal technician' });
  await db.execute(
    "INSERT INTO assets(id,org_id,station_id,tag,name) VALUES('n','o','n','NA','Pump')",
  );
  await change('pm', 'task', { ...first, asset: 'n' });
  await assert.rejects(change('manager', 'settings', { ...details, station: 's' }), {
    code: 'scope',
  });
  await assert.rejects(change('manager', 'settings', { ...details, delivery: 'Contractor' }), {
    code: 'scope',
  });
  const task = (await tasks(db, a.field, project))[0].id;
  const edit = { ...first, asset: 'n', task, name: 'New scope', note: 'Revised' };
  await assert.rejects(change('field', 'editTask', edit), { code: 'denied' });
  await change('pm', 'editTask', edit);
  assert.equal((await tasks(db, a.field, project))[0].title, edit.name);
  await change('field', 'cost', { task, name: 'Parts', amount: '120' });
  const cost = (await ledger(db, await read())).internal[0].id;
  const correction = {
    cost,
    name: 'Parts and delivery',
    amount: '125.79',
    note: 'Include delivery',
  };
  await assert.rejects(change('manager', 'editCost', correction), { code: 'denied' });
  await change('field', 'editCost', correction);
  assert.equal((await ledger(db, await read())).pending, 12579);
  await change('manager', 'approveCost', { cost });
  await assert.rejects(change('field', 'editCost', correction), { code: 'denied' });
  assert.equal((await ledger(db, await read())).approved, 12579);
  assert.ok((await events(db, await read())).some((e) => e.event === 'Cost revised'));
});

test('Sample assignments also work without a dedicated technician and leave live actions intact', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  await db.execute("UPDATE users SET deleted_at='2025-01-01' WHERE id='field'");
  const project = await changeProject(db, a.manager, create);
  await changeProject(db, a.manager, {
    action: 'addMember',
    project,
    version: '1',
    duty: 'Engineer',
    member: 'engineer',
  });
  await changeProject(db, a.pm, { action: 'task', project, version: '2', ...second });
  const before = await projectActions(db, a.engineer);
  assert.equal(before.length, 1);
  const id = await changeProject(db, a.manager, { action: 'sample', station: 's' });
  const sample = (await projects(db, a.manager, id))[0];
  const items = await tasks(db, a.manager, id);
  assert.equal(items.length, 6);
  for (const item of items) {
    assert.notEqual(item.worker_id, 'field');
    assert.equal(new Set([sample.manager_id, item.owner_id, item.worker_id]).size, 3);
  }
  assert.deepEqual(await projectActions(db, a.engineer), before);
});

test('Role administration changes one team without changing account grants or project settings', async (ctx) => {
  const { db, close } = database();
  ctx.after(close);
  const a = await fixture(db);
  await db.executeMultiple(`
    INSERT INTO users(id,org_id,full_name,email) VALUES('admin','o','Admin','admin@example.test');
    INSERT INTO user_roles(user_id,role_id) SELECT 'admin',id FROM roles WHERE code='ADMIN';
  `);
  const admin = { orgId: 'o', userId: 'admin', ...(await loadUserAuth(db, 'o', 'admin')) };
  const project = await changeProject(db, admin, create);
  const other = await changeProject(db, a.owner, { ...create, name: 'Other project' });
  const read = async () => (await projects(db, admin, project))[0];
  const before = await read();
  const appoint = {
    action: 'changeManager',
    manager: 'other',
    project,
    version: '1',
    note: 'Cover leave',
  };
  for (const actor of [admin, a.owner, a.manager]) {
    assert.equal((await projectRoleChoices(db, actor))?.length, 2);
  }
  for (const actor of [
    a.pm,
    a.engineer,
    a.viewer,
    a.tech,
    a.vendor,
    a.field,
    { ...admin, perms: ['roles.manage', 'workorder.view'] },
    { ...admin, perms: ['roles.manage', 'engineer_assignments.manage'] },
    { ...admin, roles: ['ENGINEER'] },
  ]) {
    assert.equal(await projectRoleChoices(db, actor), null);
    await assert.rejects(changeProject(db, actor, appoint), { code: 'denied' });
  }
  assert.deepEqual(await projectRoleChoices(db, { ...admin, orgId: 'x' }), []);
  await assert.rejects(changeProject(db, { ...admin, orgId: 'x' }, appoint), { code: 'denied' });
  await assert.rejects(changeProject(db, admin, { ...appoint, note: ' ' }), { code: 'note' });
  for (const manager of ['field', 'pm', 'station', 'vendor', 'tech', 'unknown']) {
    await assert.rejects(changeProject(db, admin, { ...appoint, manager }), { code: 'member' });
  }
  await changeProject(db, admin, { ...appoint, budget: '0', name: 'Ignored' });
  const after = await read();
  assert.equal(after.manager_id, 'other');
  assert.equal(after.budget_minor, before.budget_minor);
  assert.equal(after.name, before.name);
  assert.equal((await projects(db, admin, other))[0].manager_id, 'pm');
  assert.deepEqual(await projects(db, a.pm, project), []);
  assert.deepEqual(await loadUserAuth(db, 'o', 'other'), {
    roles: a.other.roles,
    perms: a.other.perms,
  });
  assert.ok(
    (await events(db, after)).some(
      (e) => e.event === 'Project manager changed' && e.note.includes('Cover leave'),
    ),
  );
  await assert.rejects(changeProject(db, admin, appoint), { code: 'stale' });
  await changeProject(db, a.owner, {
    project,
    action: 'addMember',
    member: 'engineer',
    duty: 'Engineer',
    version: '2',
  });
  await changeProject(db, admin, {
    project,
    action: 'addMember',
    member: 'field',
    duty: 'Internal technician',
    version: '3',
  });
  assert.deepEqual(
    (await members(db, after)).map((m) => m.id),
    ['engineer', 'field'],
  );
  await assert.rejects(
    changeProject(db, a.owner, { ...appoint, version: '4', manager: 'engineer' }),
    { code: 'member' },
  );
  await db.execute({ sql: "UPDATE projects SET state='On hold' WHERE id=?", args: [project] });
  await changeProject(db, a.owner, { ...appoint, version: '4', manager: 'pm' });
  for (const state of ['Site review', 'Handover', 'Complete', 'Cancelled']) {
    await db.execute({ sql: 'UPDATE projects SET state=? WHERE id=?', args: [state, project] });
    assert.deepEqual(
      (await projectRoleChoices(db, admin))?.map((p) => p.id),
      [other],
    );
    await assert.rejects(changeProject(db, admin, { ...appoint, version: '5' }), {
      code: ['Complete', 'Cancelled'].includes(state) ? 'stale' : 'denied',
    });
  }
});
