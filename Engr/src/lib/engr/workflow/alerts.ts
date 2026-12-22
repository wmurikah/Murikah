import { historyTime } from '../workHistory.ts';
import type { Client } from '@libsql/client/web';
import { enqueue, type SqlExecutor, type RecipientType } from '../notify.ts';
import { usersWithPermission } from '../repos/approvers.ts';
import { independentSql, payerSql } from './sod.ts';
import {
  loadTasks,
  loadPolicy,
  kinds,
  policyKey,
  parsePolicy,
  modules,
  readTask,
  type Policy,
  type Task,
} from './monitor.ts';
import { senderSql } from '../repos/procurement.ts';

export async function savePolicy(db: Client, orgId: string, user: string, policy: Policy) {
  const json = JSON.stringify(policy);
  await db.batch(
    [
      {
        sql: `INSERT INTO org_settings(org_id,key,value_json) VALUES(?,?,?)
 ON CONFLICT(org_id,key) DO UPDATE SET value_json=excluded.value_json,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        args: [orgId, policyKey, json],
      },
      {
        sql: `INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id,after_json) VALUES (?,?,'workflow.alerts','organisation',?,?)`,
        args: [orgId, user, orgId, json],
      },
    ],
    'write',
  );
}

type Target = { recipientType: RecipientType; recipientId: string };
export async function recipients(db: SqlExecutor, org: string, t: Task, late: boolean): Promise<Target[]> {
  if (!late && t.awaitingQuotes) {
    const pending = await db.execute({
      sql: `SELECT DISTINCT i.contractor_id FROM rfq_invitations i
 JOIN contractors c ON c.id=i.contractor_id AND c.org_id=i.org_id AND c.status='ACTIVE' AND c.deleted_at IS NULL
 WHERE i.org_id=? AND i.rfq_id=? AND i.status IN ('INVITED','VIEWED')
 AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.org_id=i.org_id AND q.rfq_id=i.rfq_id
 AND q.contractor_id=i.contractor_id AND q.status IN ('SUBMITTED','SELECTED'))
 AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.org_id=i.org_id AND n.entity_type='rfq' AND n.entity_id=i.rfq_id
 AND n.template_key='rfq.reminder' AND n.recipient_contractor_id=i.contractor_id AND julianday(n.created_at)>julianday('now','-1 hour'))`,
      args: [org, t.id],
    });
    return pending.rows.map((r) => ({
      recipientType: 'contractor',
      recipientId: String(r.contractor_id),
    }));
  }
  if (!late && (t.vendor || t.tech)) {
    const id = t.vendor || t.tech;
    const table = t.vendor ? 'contractors' : 'technicians';
    const active = await db.execute({
      sql: `SELECT 1 FROM ${table} WHERE id=? AND org_id=? AND status='ACTIVE' AND deleted_at IS NULL`,
      args: [id, org],
    });
    return active.rows.length
      ? [{ recipientType: t.vendor ? 'contractor' : 'technician', recipientId: id }]
      : [];
  }
  const needsStationManager =
    (t.kind === 'asset_transfer' && t.code !== 'REQUESTED') ||
    ['arrival.confirm', 'jobcard.confirm'].includes(t.permission);
  if (!late && needsStationManager && !t.person) return [];
  const view = modules[t.kind][1];
  const permission = late
    ? t.financeStage
      ? 'bill.approve.finance'
      : 'workorder.assign'
    : t.permission;
  if (!permission) return [];
  const authorized = await usersWithPermission(db, org, permission);
  const visible = new Set(
    await usersWithPermission(db, org, !late && t.kind === 'asset_transfer' ? permission : view),
  );
  const targets: Target[] = [];
  for (const id of authorized) {
    if (!visible.has(id) || (!late && ((t.person && id !== t.person) || id === t.except))) continue;
    if (!late) {
      const sql =
        t.kind === 'work_cost'
          ? `SELECT 1 FROM work_costs wc WHERE wc.org_id=? AND wc.id=? AND ${independentSql('cost')}`
          : t.kind === 'bill'
            ? `SELECT 1 FROM bills b WHERE b.org_id=? AND b.id=? AND ${t.permission === 'payment.record' ? payerSql : independentSql('bill')}`
            : t.kind === 'rfq' && t.code === 'SENT_TO_PROCUREMENT'
              ? `SELECT 1 FROM rfqs rq WHERE rq.org_id=? AND rq.id=? AND ${senderSql} IS NOT ?`
              : '';
      if (
        sql &&
        !(
          await db.execute({
            sql,
            args: [
              org,
              t.id,
              id,
              ...(t.kind === 'work_cost' || (t.kind === 'bill' && t.permission !== 'payment.record')
                ? [id]
                : []),
            ],
          })
        ).rows.length
      )
        continue;
    }
    targets.push({ recipientType: 'user', recipientId: id });
  }
  return targets;
}
function event(t: Task, late: boolean) {
  return JSON.stringify([t.code, t.permission, t.person, t.vendor, t.tech, t.since, t.due, late]);
}
function escalation(t: Task, policy: Policy, now: number) {
  return !!t.due && now >= Date.parse(t.due) + policy.escalationHours * 3600000;
}
// Re-read under the write lock. The audit marker commits with all channels, so
// repeated worker invocations cannot send the same stage alert twice.
async function deliver(db: Client, org: string, original: Task, now: number) {
  const tx = await db.transaction('write');
  try {
    const policy = await loadPolicy(tx, org);
    const t = await readTask(tx, org, original.kind, original.id, policy);
    if (
      !policy.enabled ||
      !t?.covered ||
      !t.due ||
      !policy.hours[t.kind] ||
      Date.parse(t.due) > now
    ) {
      await tx.rollback();
      return false;
    }
    const late = escalation(t, policy, now);
    const token = event(t, late);
    if (
      (
        await tx.execute({
          sql: `SELECT 1 FROM audit_logs WHERE org_id=? AND action='workflow.alert' AND entity_type=? AND entity_id=? AND after_json=? LIMIT 1`,
          args: [org, t.kind, t.id, token],
        })
      ).rows.length
    ) {
      await tx.rollback();
      return false;
    }
    let targets = await recipients(tx, org, t, late);
    const fallback = !targets.length && !late;
    if (fallback) targets = await recipients(tx, org, t, true);
    if (!targets.length) {
      await tx.rollback();
      return false;
    }
    const deadline = historyTime(t.due)?.local;
    for (const target of targets) {
      await enqueue(tx, org, {
        ...target,
        entityType: t.kind,
        entityId: t.id,
        templateKey: late ? 'workflow.escalation' : 'workflow.reminder',
        subject: (late ? 'Escalation · ' : 'Overdue · ') + t.ref,
        body: [
          `${modules[t.kind][0]} · ${t.status}.`,
          deadline && `Due ${deadline}.`,
          late || fallback
            ? `Follow up with ${t.owner}. Approval restrictions still apply.`
            : `${t.action.replace(/\.$/, '')}.`,
        ].filter(Boolean).join(' '),
      });
    }
    await tx.execute({
      sql: `INSERT INTO audit_logs(org_id,action,entity_type,entity_id,after_json) VALUES (?,'workflow.alert',?,?,?)`,
      args: [org, t.kind, t.id, token],
    });
    await tx.commit();
    return true;
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}
export async function scanWorkflowAlerts(db: Client, now = Date.now()) {
  const settings = await db.execute({
    sql: `SELECT os.org_id,os.value_json FROM org_settings os JOIN organisations o ON o.id=os.org_id
 WHERE os.key=? AND o.status='ACTIVE' AND o.deleted_at IS NULL`,
    args: [policyKey],
  });
  let queued = 0;
  for (const row of settings.rows) {
    const org = String(row.org_id),
      policy = parsePolicy(row.value_json);
    if (!policy.enabled) continue;
    try {
      const selected = kinds.filter((k) => policy.hours[k]);
      const tasks = await loadTasks(db, org, selected, policy);
      const due = tasks.filter((task) => task.due && Date.parse(task.due) <= now);
      if (!due.length) continue;
      const history = await db.execute({
        sql: `SELECT entity_type,entity_id,after_json FROM audit_logs WHERE org_id=? AND action='workflow.alert'
        AND entity_id IN (SELECT value FROM json_each(?))`,
        args: [org, JSON.stringify(due.map((task) => task.id))],
      });
      const sent = new Set(
        history.rows.map((r) => JSON.stringify([r.entity_type, r.entity_id, r.after_json])),
      );
      let count = 0;
      for (const t of due) {
        if (sent.has(JSON.stringify([t.kind, t.id, event(t, escalation(t, policy, now))])))
          continue;
        if (await deliver(db, org, t, now)) {
          queued++;
          if (++count >= 20) break;
        }
      }
    } catch (error) {
      console.error('[engr.alerts] Organisation scan failed', org, error);
    }
  }
  return queued;
}
