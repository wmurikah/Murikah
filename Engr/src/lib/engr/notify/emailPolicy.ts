import type { SqlExecutor } from '../notify.ts';

export const emailKey = 'engineering_email_v1';
export const defaults = {
  enabled: true,
  firstRunEat: '2026-12-23T10:00',
  daily: true,
  dailyTime: '08:00',
  weekly: true,
  weeklyDay: 1,
  weeklyTime: '08:00',
  reminders: true,
  beforeHours: 2,
  repeatHours: 24,
  noTargetHours: 24,
  escalateHours: 24,
  criticalHours: 0,
  contractors: true,
  contractorHours: 24,
  projects: true,
  suppressClosed: true,
  ccInternal: true,
  ccContractor: true,
  ccAssignedEngineer: true,
  ccUserIds: [] as string[],
};
export type EmailPolicy = typeof defaults;
export const switches = {
  enabled: 'Scheduled email',
  daily: 'Daily summary',
  weekly: 'Weekly summary',
  reminders: 'Action reminders and escalations',
  contractors: 'Contractor and technician reminders',
  projects: 'Project updates and reminders',
  suppressClosed: 'Suppress obsolete action emails after closure or cancellation',
  ccInternal: 'CC Hass staff on internal operations emails',
  ccContractor: 'CC Hass staff on contractor and technician operations emails',
};
export const hourFields = {
  beforeHours: 'Before deadline (0 disables)',
  repeatHours: 'Repeat overdue reminders',
  contractorHours: 'Repeat contractor reminders',
  noTargetHours: 'First reminder without a deadline',
  escalateHours: 'Escalate after deadline',
  criticalHours: 'Escalate critical work after deadline',
};
const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export function validPolicy(p: EmailPolicy) {
  return (
    !!p &&
    Object.keys(switches).every((k) => typeof p[k as keyof EmailPolicy] === 'boolean') &&
    Object.keys(hourFields).every((k) => {
      const n = p[k as keyof typeof hourFields];
      return (
        Number.isInteger(n) &&
        n <= 8760 &&
        n >= (['beforeHours', 'escalateHours', 'criticalHours'].includes(k) ? 0 : 1)
      );
    }) &&
    Number.isInteger(p.weeklyDay) &&
    p.weeklyDay >= 0 &&
    p.weeklyDay <= 6 &&
    typeof p.firstRunEat === 'string' &&
    /^\d{4}-\d\d-\d\dT/.test(p.firstRunEat) &&
    time.test(p.firstRunEat.slice(11)) &&
    Number.isFinite(Date.parse(p.firstRunEat + '+03:00')) &&
    new Date(p.firstRunEat + 'Z').toISOString().slice(0, 16) === p.firstRunEat &&
    time.test(p.dailyTime) &&
    time.test(p.weeklyTime) &&
    Array.isArray(p.ccUserIds) &&
    p.ccUserIds.length <= 10 &&
    p.ccUserIds.every((id) => typeof id === 'string' && id.length > 0)
  );
}
export function parseEmailPolicy(raw: unknown): EmailPolicy {
  try {
    const p = { ccInternal: true, ccContractor: true, ...JSON.parse(String(raw)) };
    if (validPolicy(p)) return p;
  } catch {
    /* Fail closed on a missing or invalid policy. */
  }
  return {
    ...defaults,
    enabled: false,
    ccAssignedEngineer: false,
    ccInternal: false,
    ccContractor: false,
  };
}
export function policyForm(form: FormData): EmailPolicy {
  const p = { ...defaults, ccAssignedEngineer: false };
  for (const k of Object.keys(switches) as (keyof typeof switches)[]) p[k] = form.has(k);
  for (const k of Object.keys(hourFields) as (keyof typeof hourFields)[])
    p[k] = Number(form.get(k) || NaN);
  return {
    ...p,
    firstRunEat: String(form.get('firstRunEat')),
    dailyTime: String(form.get('dailyTime')),
    weeklyTime: String(form.get('weeklyTime')),
    weeklyDay: Number(form.get('weeklyDay') ?? NaN),
    ccUserIds: form.getAll('ccUserIds').map(String),
  };
}

// Match exactly one active Hass root. Never change a tenant's channel opt-in.
const hassRoot = `SELECT id FROM organisations WHERE parent_org_id IS NULL
 AND lower(trim(name)) IN ('hass','hass group') AND status='ACTIVE' AND deleted_at IS NULL`;
export const seedEmailPolicy = {
  sql: `WITH target AS (${hassRoot})
 INSERT INTO org_settings(org_id,key,value_json)
 SELECT id,?,? FROM target WHERE (SELECT count(*) FROM target)=1
 ON CONFLICT(org_id,key) DO NOTHING`,
  args: [emailKey, JSON.stringify(defaults)],
};

export async function emailSettings(db: SqlExecutor, org: string) {
  const result = await db.execute({
    sql: "SELECT key,value_json FROM org_settings WHERE org_id=? AND key IN (?, 'notification_channels')",
    args: [org, emailKey],
  });
  const value = (k: string) => result.rows.find((r) => r.key === k)?.value_json;
  const policy = parseEmailPolicy(value(emailKey));
  let channel = false;
  try {
    const list = JSON.parse(String(value('notification_channels')));
    channel = Array.isArray(list) && list.includes('EMAIL');
  } catch {
    /* No email channel configured. */
  }
  return { policy, channel, configured: value(emailKey) !== undefined };
}

// Show the same defaults on the settings page even before the first cron tick.
export async function emailFormDefaults(db: SqlExecutor, org: string) {
  const { configured, policy } = await emailSettings(db, org);
  if (configured) return policy;
  const roots = await db.execute(hassRoot);
  return roots.rows.length === 1 && roots.rows[0].id === org ? defaults : policy;
}

export async function ccChoices(db: SqlExecutor, org: string) {
  const result = await db.execute({
    sql: `SELECT DISTINCT u.id,u.full_name FROM users u JOIN user_roles ur ON ur.user_id=u.id
  JOIN roles r ON r.id=ur.role_id AND (r.org_id IS NULL OR r.org_id=u.org_id)
  WHERE u.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL AND r.code IN ('ENGINEER','ENGINEERING_MANAGER')
  AND u.email IS NOT NULL ORDER BY u.full_name`,
    args: [org],
  });
  return result.rows.map((r) => ({ id: String(r.id), name: String(r.full_name) }));
}
