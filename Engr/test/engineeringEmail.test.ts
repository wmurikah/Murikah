import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createClient } from '@libsql/client';
import { runMigrations } from '../db/migrate.ts';
import {
  authPath,
  continueAt,
  pageDestination,
  safeMfaNext,
} from '../src/lib/engr/auth/mfaGate.ts';
import {
  defaults,
  emailFormDefaults,
  emailSettings,
  validPolicy,
} from '../src/lib/engr/notify/emailPolicy.ts';
import { mailLink } from '../src/lib/engr/notify/renderEmail.ts';
import {
  scanEmailSchedule,
  summaries,
  reminder,
  type ProjectStep,
} from '../src/lib/engr/notify/schedule.ts';
import { runDispatch } from '../src/lib/engr/notify/dispatch.ts';
import { fixedClock } from '../src/lib/engr/time.ts';
import { saveNotificationSettings } from '../src/lib/engr/repos/notificationSettings.ts';

const first = new Date('2026-12-23T10:00:00+03:00');
const at = (hours: number) => new Date(first.getTime() + 3600000 * hours);
const sql = readFileSync(
  new URL('../docs/sql/014_engineering_email_defaults.sql', import.meta.url),
  'utf8',
);
async function fixture(ctx: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'engr-mail-'));
  const db = createClient({ url: 'file:' + join(dir, 'db') });
  const original = globalThis.fetch;
  ctx.after(() => {
    globalThis.fetch = original;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await runMigrations(db);
  await db.execute(
    "INSERT INTO organisations(id,name,slug) VALUES ('org','Hass Group','hass'),('x','Other','other')",
  );
  for (const [id, role] of Object.entries({
    manager: 'ENGINEERING_MANAGER',
    engineer: 'ENGINEER',
    station: 'STATION_MANAGER',
    field: 'INTERNAL_TECHNICIAN',
    vendor: 'CONTRACTOR',
    extra: 'ENGINEER',
  })) {
    await db.execute({
      sql: "INSERT INTO users(id,org_id,full_name,email) VALUES(?,'org',?,?)",
      args: [id, id, id + '@example.test'],
    });
    await db.execute({
      sql: 'INSERT INTO user_roles(user_id,role_id) SELECT ?,id FROM roles WHERE code=? AND org_id IS NULL',
      args: [id, role],
    });
  }
  await db.executeMultiple(`INSERT INTO org_settings(org_id,key,value_json) VALUES('org','notification_channels','["IN_APP","EMAIL"]');
 INSERT INTO stations(id,org_id,code,name,station_manager_id) VALUES ('s','org','GP','Green Park','station');
 INSERT INTO contractors(id,org_id,name,email,portal_user_id) VALUES('v','org','Local contractor','vendor@example.test','vendor');
 INSERT INTO service_requests(id,org_id,station_id,request_no,raised_by,issue,priority,updated_at)
 VALUES('sr','org','s','SR-2026-0009','station','Genset <img src=x> & oil','HIGH','2026-12-22T06:00:00Z');
 INSERT INTO work_orders(id,org_id,station_id,wo_no,contractor_id,created_by,status,updated_at)
 VALUES('wo','org','s','WO-2026-0007','v','manager','CONTRACTOR_ACCEPTED','2026-12-22T06:00:00Z');`);
  const sent: {
    html: string;
    text: string;
    to: string[];
    cc?: string[];
    subject: string;
    headers?: Record<string, string>;
  }[] = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    sent.push(JSON.parse(String(options?.body)));
    return new Response('{}', { status: 202 });
  };
  const drain = (date = first) =>
    runDispatch(
      db,
      {
        mode: 'production',
        email: { apiKey: 'mock', from: 'mock@example.test' },
        at: null,
        cronSecret: null,
        webhookSecret: null,
      },
      fixedClock(date),
      { limit: 200 },
    );
  const scan = (date = first) => scanEmailSchedule(db, date);
  return { db, scan, sent, drain };
}
test('Drizzle settings script is repeatable, scoped and matches auto-seeding; settings edits are validated', async (ctx) => {
  const { db, scan } = await fixture(ctx);
  assert.doesNotMatch(sql, /\b(BEGIN|END|ROLLBACK|COMMIT)\b/i);
  await db.executeMultiple(sql);
  assert.deepEqual((await emailSettings(db, 'org')).policy, defaults);
  assert.equal((await emailSettings(db, 'x')).policy.enabled, false);
  const save = (ccUserIds: string[]) =>
    saveNotificationSettings(
      db,
      { orgId: 'org', userId: 'manager' },
      {
        emailEnabled: false,
        smsEnabled: false,
        quietStart: '',
        quietEnd: '',
        smsMonthlyCap: null,
        emailPolicy: { ...defaults, repeatHours: 6, ccUserIds },
      },
    );
  assert.equal((await save(['vendor'])).ok, false);
  assert.equal((await save(['engineer'])).ok, true);
  await db.execute(
    "UPDATE org_settings SET value_json=json_set(value_json,'$.firstRunEat','2026-12-22T17:00') WHERE key='engineering_email_v1'",
  );
  await db.executeMultiple(sql);
  assert.equal((await emailSettings(db, 'org')).policy.firstRunEat, '2026-12-23T10:00');
  assert.equal(await scan(), 0);
  assert.equal((await emailSettings(db, 'org')).policy.repeatHours, 6);
  assert.equal(validPolicy({ ...defaults, criticalHours: -1 }), false);
  assert.equal(validPolicy({ ...defaults, contractorHours: 0 }), false);
});
test('first run, same-day catch-up and combined Monday summary use Nairobi time', () => {
  assert.deepEqual(summaries(defaults, new Date(+first - 1)), []);
  assert.deepEqual(summaries(defaults, first), ['daily']);
  assert.deepEqual(summaries(defaults, at(4)), ['daily']);
  assert.deepEqual(summaries(defaults, at(21)), []);
  assert.deepEqual(summaries(defaults, at(22)), ['daily']);
  assert.deepEqual(summaries(defaults, at(118)), ['weekly']);
  assert.deepEqual(summaries({ ...defaults, weeklyTime: '07:30' }, at(118)), ['daily', 'weekly']);
  const step = { kind: 'project', due: at(2).toISOString(), priority: 'HIGH' } as ProjectStep;
  assert.equal(reminder(defaults, step, first)?.phase, 'before');
  assert.equal(reminder(defaults, step, at(2))?.escalate, false);
  assert.equal(reminder(defaults, step, at(26))?.escalate, true);
  assert.equal(reminder(defaults, { ...step, priority: 'CRITICAL' }, at(2))?.escalate, true);
});
test('record, query and action survive password change, login errors and MFA without an external redirect', () => {
  for (const path of [
    '/projects/p?tab=tasks#t-id',
    '/contractor/workorders/id#assign-technician',
    '/technician/workorders/id#complete-job',
    '/actions?view=operations',
    '/payments?focus=abc',
  ]) {
    const u = new URL(mailLink(path));
    u.hash = '';
    let next = continueAt('/login', pageDestination(u.pathname, u));
    for (const form of [
      '/api/auth/login',
      '/login?error=1',
      '/change-password',
      '/api/auth/change-password',
      '/mfa/enroll',
      '/api/auth/mfa/enroll/start',
      '/mfa/challenge',
      '/',
    ])
      next = authPath(form, new URL(next, u.origin));
    assert.equal(next, path);
  }
  for (const path of [
    'https://other.example',
    '//other.example',
    '/api/admin/users',
    '/actions/../api/auth/logout',
    '/actions/%2f%2fexample',
  ])
    assert.equal(safeMfaNext(path, 'https://engr.murikah.com'), '/');
});
test('legacy reminder emails cannot bypass the start time or a paused schedule', async (ctx) => {
  const { db, scan, drain, sent } = await fixture(ctx);
  assert.deepEqual(await emailFormDefaults(db, 'org'), defaults);
  assert.equal((await emailFormDefaults(db, 'x')).enabled, false);
  await scan(at(-1));
  const insert = () =>
    db.execute(`INSERT INTO notifications(org_id,channel,recipient_user_id,entity_type,entity_id,subject,template_key)
    VALUES('org','EMAIL','manager','service_request','sr','Legacy reminder','workflow.reminder')`);
  await insert();
  await drain(at(-1));
  assert.equal(sent.length, 0);
  await db.execute({
    sql: "UPDATE org_settings SET value_json=? WHERE key='engineering_email_v1'",
    args: [JSON.stringify({ ...defaults, enabled: false })],
  });
  await insert();
  await scan();
  await drain();
  assert.equal(sent.length, 0);
});
test('live queue, manager digest and contractor isolation; concurrent scans deduplicate; repeats respect the interval', async (ctx) => {
  const { db, scan, sent, drain } = await fixture(ctx);
  for (const time of [
    '2026-12-22T17:00:00+03:00',
    '2026-12-23T08:00:00+03:00',
    '2026-12-23T09:59:59.999+03:00',
  ]) {
    const date = new Date(time);
    assert.deepEqual(summaries(defaults, date), []);
    assert.equal(await scan(date), 0);
  }
  await Promise.all([scan(), scan()]);
  assert.equal(await scan(), 0);
  const result = await drain();
  assert.equal(result.held, 0);
  assert.equal(result.sent, 3);
  const summary = sent.find((m) => m.subject.startsWith('Daily'))!;
  assert.deepEqual(summary.to, ['manager@example.test']);
  assert.match(summary.html, /WO-2026-0007/);
  assert.match(summary.html, /SR-2026-0009/);
  assert.match(summary.text, /Local contractor/);
  const vendor = sent.find((m) => m.to[0] === 'vendor@example.test')!;
  assert.match(vendor.html, /Assign technician/);
  assert.match(
    vendor.text,
    /contractor\/workorders\/wo\?section=assign-technician#assign-technician/,
  );
  assert.doesNotMatch(vendor.html, /SR-2026|manager@example/);
  assert.equal(vendor.cc, undefined);
  const sr = sent.find((m) => m.subject.startsWith('Pending'))!;
  assert.match(sr.html, /section=engineering-queue/);
  assert.match(sr.html, /&lt;img src=x&gt; &amp; oil/);
  assert.doesNotMatch(sr.html, /<img|UTC/);
  assert.equal(await scan(at(1)), 0);
  await db.execute("UPDATE service_requests SET status='CANCELLED'");
  await scan(at(24));
  await drain(at(24));
  const follow = sent.filter((m) => m.to[0] === 'vendor@example.test');
  assert.equal(follow.length, 2);
  assert.equal(follow[1].headers?.['In-Reply-To'], follow[0].headers?.['Message-ID']);
  assert.ok(sent.some((m) => m.to[0] === 'manager@example.test' && m.html.includes('ESCALATION')));
});
test('recheck cancellations, quiet hours, permission revocation and current project assignments at send time', async (ctx) => {
  const { db, scan, sent, drain } = await fixture(ctx);
  await db.executeMultiple(`INSERT INTO org_settings(org_id,key,value_json) VALUES('org','quiet_hours','{"start":"10:00","end":"11:00"}');
 INSERT INTO projects(id,org_id,project_no,name,station_id,delivery,start_day,end_day,currency,budget_minor,manager_id,created_by)
 VALUES('p','org','PR-001','Roof','s','Internal','2026-12-01','2026-12-29','KES',0,'manager','manager');
 INSERT INTO project_members(org_id,project_id,user_id,duty) VALUES('org','p','field','Internal technician');
 INSERT INTO project_tasks(id,org_id,project_id,task_no,title,owner_id,worker_id,start_day,end_day)
 VALUES('t','org','p',1,'Inspect panels','engineer','field','2026-12-19','2026-12-22');`);
  await scan();
  await drain();
  assert.equal(sent.length, 0);
  await db.executeMultiple(`UPDATE work_orders SET status='CANCELLED';
 UPDATE service_requests SET status='CANCELLED';
 DELETE FROM user_roles WHERE user_id='manager';`);
  const result = await drain(at(1));
  assert.equal(result.sent, 1);
  assert.equal(result.held, 0);
  assert.deepEqual(sent[0].to, ['field@example.test']);
  assert.match(sent[0].text, /projects\/p\?tab=tasks&section=t-t#t-t/);
  await scan(at(26));
  await db.execute("UPDATE project_tasks SET state='Complete'");
  await drain(at(26));
  assert.equal(sent.length, 1);
});
test('designated CC is restricted to internal reminders and is revalidated before sending', async (ctx) => {
  const { db, scan, sent, drain } = await fixture(ctx);
  await db.execute({
    sql: "INSERT INTO org_settings(org_id,key,value_json) VALUES('org','engineering_email_v1',?)",
    args: [
      JSON.stringify({
        ...defaults,
        ccUserIds: ['engineer', 'extra', 'vendor'],
        contractors: false,
      }),
    ],
  });
  await scan();
  await db.execute("DELETE FROM user_roles WHERE user_id='extra'");
  await drain();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.find((m) => m.subject.startsWith('Pending'))?.cc, [
    'engineer@example.test',
  ]);
  assert.equal(sent.find((m) => m.subject.startsWith('Daily'))?.cc, undefined);
});

test('real login, forced password change and MFA handlers return to the emailed action', async (ctx) => {
  const { db } = await fixture(ctx);
  const { registerHooks } = await import('node:module');
  const { hashPassword } = await import('../src/lib/engr/auth/password.ts');
  const { hashRecoveryCode } = await import('../src/lib/engr/auth/mfa.ts');
  const password = crypto.randomUUID() + '!aA1';
  const updated = crypto.randomUUID() + '!bB2';
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  const code = 'ABCDE23456';
  await db.execute({
    sql: "UPDATE users SET must_change_password=1,password_hash=? WHERE id='manager'",
    args: [await hashPassword(password)],
  });
  await db.execute(
    "INSERT INTO user_mfa(user_id,secret_ciphertext,secret_iv,enabled_at) VALUES ('manager','test','test','2026-12-01')",
  );
  await db.execute({
    sql: "INSERT INTO mfa_recovery_codes(user_id,code_hash) VALUES('manager',?)",
    args: [await hashRecoveryCode(code)],
  });
  const stub = (src: string) => ({
    shortCircuit: true,
    url: 'data:text/javascript,' + encodeURIComponent(src),
  });
  globalThis.emailTestDb = db;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'astro:middleware') return stub('export const defineMiddleware = m => m');
      if (specifier === '@engr/env')
        return stub(
          'export const getEngrEnv=()=>({sessionSecret:' +
            JSON.stringify(secret) +
            ',mfaEncryptionKey:"configured"})',
        );
      if (specifier === '@engr/db') return stub('export const getDb=()=>globalThis.emailTestDb');
      if (specifier.startsWith('@engr/'))
        return next(
          new URL('../src/lib/engr/' + specifier.slice(6) + '.ts', import.meta.url).href,
          context,
        );
      if (
        specifier.startsWith('.') &&
        !specifier.endsWith('.ts') &&
        context.parentURL?.includes('/src/lib/engr/')
      )
        return next(specifier + '.ts', context);
      return next(specifier, context);
    },
  });
  ctx.after(() => {
    hooks.deregister();
    delete globalThis.emailTestDb;
  });
  globalThis.fetch = async () => new Response('');
  const { onRequest } = await import('../src/middleware.ts');
  const { POST: login } = await import('../src/pages/engr/api/auth/login.ts');
  const { POST: change } = await import('../src/pages/engr/api/auth/change-password.ts');
  const { POST: challenge } = await import('../src/pages/engr/api/auth/mfa/challenge.ts');
  const original = '/requests/sr#engineering-queue';
  const link = new URL(mailLink(original));
  let cookie = '';
  async function call(path: string, handler?, data?) {
    const url = new URL('/engr' + path, link.origin);
    const request = new Request(url, {
      method: handler ? 'POST' : 'GET',
      headers: { cookie },
      body: handler ? new URLSearchParams(data) : undefined,
    });
    const context = {
      request,
      url,
      locals: {},
      redirect: (path: string) => new Response(null, { status: 303, headers: { location: path } }),
    };
    const res = await onRequest(context, () =>
      handler ? handler(context) : new Response('detail'),
    );
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return res.headers.get('location') ?? (await res.text());
  }
  const signin = await call(link.pathname + link.search);
  assert.equal(new URL(signin, link.origin).searchParams.get('next'), original);
  const changePage = await call(authPath('/api/auth/login', new URL(signin, link.origin)), login, {
    email: 'manager@example.test',
    password,
  });
  assert.ok(changePage.startsWith('/change-password?next='), changePage);
  const mfa = await call(
    authPath('/api/auth/change-password', new URL(changePage, link.origin)),
    change,
    { current_password: password, new_password: updated, confirm_password: updated },
  );
  assert.ok(mfa.startsWith('/mfa/challenge?next='), mfa);
  const next = new URL(mfa, link.origin).searchParams.get('next');
  assert.equal(await call('/api/auth/mfa/challenge', challenge, { next, code }), original);
  assert.equal(await call('/requests/sr'), 'detail');
});

test('project cost, handover, approval boundaries and project switch', async (ctx) => {
  const { db, scan, drain, sent } = await fixture(ctx);
  await db.executeMultiple(`UPDATE service_requests SET status='CANCELLED';
 UPDATE work_orders SET status='CLOSED';
 INSERT INTO projects(id,org_id,project_no,name,station_id,delivery,start_day,end_day,currency,budget_minor,manager_id,created_by,state)
 VALUES('p','org','PR-001','Roof','s','Internal','2026-12-01','2026-12-22','KES',0,'engineer','manager','Active'),
 ('p2','org','PR-002','Other','s','Internal','2026-12-01','2026-12-22','KES',0,'engineer','manager','Site review');
 INSERT INTO project_tasks(id,org_id,project_id,task_no,title,owner_id,worker_id,start_day,end_day,state)
 VALUES('t','org','p',1,'Survey','extra','field','2026-12-19','2026-12-22','Complete');
 INSERT INTO project_internal_costs(id,org_id,project_id,task_id,reference,amount_minor,maker_id)
 VALUES('c','org','p','t','REF-1',3500,'engineer'),('own','org','p','t','REF-2',500,'manager');`);
  await scan();
  await drain();
  const action = sent.find(
    (m) => m.html.includes('Review cost') && !m.subject.startsWith('Daily'),
  )!;
  assert.deepEqual(action.to, ['manager@example.test']);
  assert.match(action.text, /tab=costs&section=cost-c#cost-c/);
  assert.ok(
    sent.some(
      (m) => m.to[0] === 'station@example.test' && m.text.includes('/projects/p2?tab=handover'),
    ),
  );
  assert.ok(
    !sent.some(
      (m) =>
        m.to[0] === 'manager@example.test' &&
        m.text.includes('#cost-own') &&
        !m.subject.startsWith('Daily'),
    ),
  );
  const previous = sent.length;
  await scan(at(24));
  await db.execute({
    sql: "UPDATE org_settings SET value_json=? WHERE key='engineering_email_v1'",
    args: [JSON.stringify({ ...defaults, projects: false })],
  });
  await drain(at(24));
  assert.equal(sent.length, previous);
});

test('stale assignment emails are suppressed and a contractor never receives the internal follow-up', async (ctx) => {
  const { db, scan, drain, sent } = await fixture(ctx);
  await db.executeMultiple(`UPDATE service_requests SET assigned_engineer_id='engineer',status='ACCEPTED';
 UPDATE work_orders SET request_id='sr',updated_at='2026-12-22T05:00:00Z';
 INSERT INTO notifications(org_id,channel,recipient_contractor_id,entity_type,entity_id,subject,template_key)
 VALUES('org','EMAIL','v','work_order','wo','Please accept','workorder.assigned');`);
  await scan();
  await drain();
  assert.equal(sent.filter((m) => m.to[0] === 'vendor@example.test').length, 1);
  const copy = sent.find(
    (m) => m.to[0] === 'engineer@example.test' && m.text.includes('/workorders/wo'),
  )!;
  assert.ok(copy);
  assert.doesNotMatch(copy.text, /contractor\/workorders/);
  assert.match(copy.html, /FOR FOLLOW-UP/);
  await scan(at(24));
  await db.execute("UPDATE users SET status='SUSPENDED' WHERE id='vendor'");
  await drain(at(24));
  assert.equal(sent.filter((m) => m.to[0] === 'vendor@example.test').length, 1);
});

test('one combined Monday message and a deferred rate-limited delivery retain a single queue identity', async (ctx) => {
  const { db, scan, drain, sent } = await fixture(ctx);
  const monday = at(118);
  await db.execute({
    sql: "INSERT INTO org_settings(org_id,key,value_json) VALUES('org','engineering_email_v1',?)",
    args: [JSON.stringify({ ...defaults, reminders: false })],
  });
  assert.equal(await scan(monday), 1);
  const mock = globalThis.fetch;
  globalThis.fetch = async () => new Response('Rate limited', { status: 429 });
  assert.equal((await drain(monday)).held, 1);
  globalThis.fetch = mock;
  assert.equal(await scan(at(119)), 0);
  assert.equal((await drain(at(119))).sent, 1);
  assert.match(sent[0].subject, /Weekly/);
  assert.match(sent[0].text, /section=engineering-queue/);
  assert.equal(await scan(at(120)), 0);
});
