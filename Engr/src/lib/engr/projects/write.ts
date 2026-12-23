import type { Client, InValue } from '@libsql/client/web';
import { enqueue } from '../notify.ts';
import { usersWithPermission } from '../repos/approvers.ts';
import { insertUpload, type Upload } from '../repos/attachments.ts';
import { eatDateString } from '../time.ts';
import {
  projects,
  canEditTeam,
  employees,
  permissions,
  rights,
  taskAccess,
  tasks,
  rows,
  members,
  failedOrder,
  type Actor,
} from './read.ts';
import { createSample, sampleNumber } from './sample.ts';
import { ledger } from './ledger.ts';

export const errors = {
  sampleTeam:
    'You need two eligible engineering staff and a third engineer or internal technician. Check active accounts under Users.',
  sampleScope:
    'Sample projects use internal tasks only. Leave live requests, assets and orders unlinked.',
  scope:
    'Keep the location of linked work and choose a delivery model compatible with existing tasks.',
  denied: 'You cannot perform this action.',
  stale: 'The project changed. Review the latest version before retrying.',
  invalid: 'Check the required fields and amounts.',
  dates: 'Check the project dates, task dates and dependencies.',
  member: 'Choose an active, eligible employee. PM, engineer and assigned worker must be distinct.',
  assigned: 'Reassign outstanding tasks before removing this member.',
  order: 'Select an unlinked order matching the location, contractor, request and asset.',
  blocked:
    'Complete prerequisite tasks first. Check for dependent tasks and linked costs before cancelling.',
  handover: 'Finish task reviews, resolve open costs and settle contractor bills before handover.',
  site: 'Check the active location and its assigned location manager.',
  file: 'Choose a PDF, JPEG, PNG or WebP file up to 2 MB.',
  duplicate: 'That reference or link already exists.',
  note: 'Enter a reason or a work summary, up to 2,000 characters.',
  independent: 'Another authorised person must review this work.',
  budget: 'Approved spend exceeds budget. Ask the engineering manager to revise the budget.',
};
type Code = keyof typeof errors;
export class ProjectError extends Error {
  code: Code;
  constructor(code: Code) {
    super(errors[code]);
    this.code = code;
  }
}
function check(value: unknown, code: Code = 'denied'): asserts value {
  if (!value) throw new ProjectError(code);
}
function money(value: string) {
  check(/^\d{1,11}(?:\.\d{1,2})?$/.test(value), 'invalid');
  return Math.round(Number(value) * 100);
}
function validDates(from: string, to: string) {
  for (const d of [from, to])
    check(
      /^[1-9]\d{3}-\d\d-\d\d$/.test(d) &&
        Number.isFinite(Date.parse(d)) &&
        new Date(d).toISOString().startsWith(d),
      'dates',
    );
  check(from <= to, 'dates');
}
const uid = () => crypto.randomUUID().replaceAll('-', '');
export async function changeProject(
  db: Client,
  a: Actor,
  data: Record<string, string>,
  upload?: Upload | null,
  predecessors: string[] = [],
) {
  const { orgId: org, userId: user } = a;
  const val = (k: string) => (data[k] ?? '').trim();
  const action = val('action'),
    id = ['create', 'sample'].includes(action) ? uid() : val('project'),
    note = val('note'),
    start = val('start'),
    end = val('end'),
    name = val('name');
  check(rights(a).allowed && id && !rights(a).external && !rights(a).viewer);
  check(note.length <= 2000, 'note');
  const tx = await db.transaction('write');
  const run = (sql: string, ...args: InValue[]) => tx.execute({ sql, args });
  const exists = async (sql: string, ...args: InValue[]) =>
    (await run(sql, ...args)).rows.length > 0;
  const recipients = new Set<string>();
  let reviewCost = '',
    taskId: string | null = null,
    event = '',
    detail = note,
    reference = '';
  const notify = (who: string | null) => {
    if (who && who !== user) recipients.add(who);
  };
  const managers = async () => {
    for (const u of await usersWithPermission(tx, org, 'engineer_assignments.manage')) notify(u);
  };
  const needNote = () => check(note, 'note');
  const manager = val('manager'),
    member = val('member');
  const eligible = async (who: string, field = false) => {
    const employee = (await employees(tx, org)).find(
      (e) => e.id === who && (field || e.code !== 'INTERNAL_TECHNICIAN'),
    );
    check(employee, 'member');
    return employee;
  };
  let sample = false;
  try {
    if (action === 'sample') {
      check(rights(a).manage);
      check(!upload && val('station'), 'site');
      const created = await createSample(tx, org, user, id, val('station'));
      if (created.existing) {
        await tx.commit();
        return created.existing;
      }
      if (created.error) throw new ProjectError(created.error);
      sample = true;
      event = 'Sample project created';
      detail = 'Six internal tasks · ' + sampleNumber;
      data = {
        action,
        station: val('station'),
        manager: created.manager!,
        team: created.team!.join(','),
      };
    } else if (action === 'create') {
      check(rights(a).manage);
      check(
        name && name.length <= 120 && ['Mixed', 'Internal', 'Contractor'].includes(val('delivery')),
        'invalid',
      );
      validDates(start, end);
      await eligible(manager);
      const station = val('station');
      const currency = (
        await run(
          "SELECT o.base_currency FROM stations s JOIN organisations o ON o.id=s.org_id WHERE s.org_id=? AND s.id=? AND s.status='ACTIVE' AND s.deleted_at IS NULL",
          org,
          station,
        )
      ).rows[0]?.base_currency;
      check(currency, 'site');
      const prefix = 'PRJ-' + eatDateString(new Date()).slice(0, 4) + '-';
      const count = Number(
        (
          await run(
            'SELECT count(*) n FROM projects WHERE org_id=? AND project_no LIKE ?',
            org,
            prefix + '%',
          )
        ).rows[0].n,
      );
      const number = prefix + String(count + 1).padStart(4, '0');
      await run(
        'INSERT INTO projects(id,org_id,project_no,name,station_id,delivery,start_day,end_day,currency,budget_minor,manager_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        id,
        org,
        number,
        name,
        station,
        val('delivery'),
        start,
        end,
        currency,
        money(val('budget')),
        manager,
        user,
      );
      reference = number;
      event = 'Project created';
      detail = name + ' · ' + number;
      notify(manager);
    } else {
      const p = (await projects(tx, a, id))[0];
      check(p);
      reference = p.project_no;
      sample = reference === sampleNumber;
      if (sample)
        check(
          action !== 'link' &&
            !val('asset') &&
            !val('request') &&
            !val('vendor') &&
            (!val('delivery') || val('delivery') === 'Internal'),
          'sampleScope',
        );
      const r = permissions(a, p);
      check(!r.final && p.version === Number(val('version')), 'stale');
      const all = await tasks(tx, a, id);
      const full = async () =>
        rows<{ state: string }>(
          tx,
          "SELECT state FROM project_tasks WHERE project_id=? AND org_id=? AND state<>'Cancelled'",
          id,
          org,
        );
      const mutable = canEditTeam(p.state);
      const handoverReady = async () => {
        const live = await full();
        check(live.length && live.every((t) => t.state === 'Complete'), 'handover');
        const costs = await ledger(tx, p);
        check(
          costs.settled &&
            !(await exists(
              `SELECT 1 FROM project_tasks t LEFT JOIN work_orders w ON w.org_id=t.org_id AND w.id=t.order_id WHERE t.org_id=? AND t.project_id=? AND t.state='Complete' AND t.contractor_id IS NOT NULL AND (w.status IS NOT 'CLOSED' OR w.deleted_at IS NOT NULL)`,
              org,
              id,
            )),
          'handover',
        );
        check(costs.approved <= p.budget_minor, 'budget');
      };
      const eligibleManager = async () => {
        const next = await eligible(manager);
        check(
          !(await exists(
            'SELECT 1 FROM project_members WHERE org_id=? AND project_id=? AND user_id=?',
            org,
            id,
            manager,
          )),
          'member',
        );
        return next;
      };
      if (action === 'changeManager') {
        check(r.manage && mutable);
        needNote();
        check(manager !== p.manager_id, 'member');
        const next = await eligibleManager();
        await run('UPDATE projects SET manager_id=? WHERE org_id=? AND id=?', manager, org, id);
        event = 'Project manager changed';
        detail = p.manager + ' → ' + next.name + ' · ' + note;
        notify(manager);
      } else if (action === 'settings') {
        check(r.manage && mutable);
        needNote();
        validDates(start, end);
        check(name && name.length <= 120, 'invalid');
        check(
          !all.some((t) => t.state !== 'Cancelled' && (t.start_day < start || t.end_day > end)),
          'dates',
        );
        await eligibleManager();
        const station = val('station') || p.station_id;
        const delivery = val('delivery') || p.delivery;
        check(['Internal', 'Mixed', 'Contractor'].includes(delivery), 'invalid');
        if (station !== p.station_id) {
          check(!all.some((t) => t.order_id || t.request_id || t.asset_id), 'scope');
          check(
            await exists(
              "SELECT 1 FROM stations WHERE org_id=? AND id=? AND status='ACTIVE' AND deleted_at IS NULL",
              org,
              station,
            ),
            'site',
          );
        }
        check(
          !all.some(
            (t) =>
              t.state !== 'Cancelled' &&
              ((delivery === 'Internal' && t.contractor_id) ||
                (delivery === 'Contractor' && t.worker_id)),
          ),
          'scope',
        );
        const budget = money(val('budget'));
        await run(
          'UPDATE projects SET name=?,manager_id=?,start_day=?,end_day=?,budget_minor=?,station_id=?,delivery=? WHERE org_id=? AND id=?',
          name,
          manager,
          start,
          end,
          budget,
          station,
          delivery,
          org,
          id,
        );
        event = 'Project updated';
        detail =
          note +
          ' · ' +
          name +
          ' · ' +
          start +
          ' – ' +
          end +
          ' · ' +
          p.currency +
          ' ' +
          budget / 100 +
          ' · ' +
          delivery +
          ' · Location ' +
          station +
          ' · PM ' +
          manager;
        notify(manager);
      } else if (action === 'addMember' || action === 'removeMember') {
        check(r.manage && mutable);
        const duty = val('duty');
        if (action === 'addMember') {
          check(
            ['Engineer', 'Internal technician'].includes(duty) && p.manager_id !== member,
            'member',
          );
          await eligible(member, duty === 'Internal technician');
          await run(
            'INSERT INTO project_members(org_id,project_id,user_id,duty) VALUES(?,?,?,?)',
            org,
            id,
            member,
            duty,
          );
          event = duty + ' assigned';
          if (duty === 'Engineer') notify(member);
        } else {
          needNote();
          check(
            !all.some(
              (t) =>
                !['Complete', 'Cancelled'].includes(t.state) &&
                [t.owner_id, t.worker_id].includes(member),
            ),
            'assigned',
          );
          check(
            (
              await run(
                'DELETE FROM project_members WHERE org_id=? AND project_id=? AND user_id=?',
                org,
                id,
                member,
              )
            ).rowsAffected,
            'member',
          );
          event = 'Member removed';
        }
        detail =
          String(
            (await run('SELECT full_name FROM users WHERE org_id=? AND id=?', org, member)).rows[0]
              ?.full_name,
          ) +
          ' ' +
          note;
      } else if (['pause', 'resume', 'cancelProject'].includes(action)) {
        check(r.manage && mutable);
        needNote();
        if (action === 'cancelProject') check(!(await full()).length, 'blocked');
        else check(action === 'pause' ? r.active : !r.active, 'stale');
        const state = action === 'pause' ? 'On hold' : action === 'resume' ? 'Active' : 'Cancelled';
        await run('UPDATE projects SET state=? WHERE org_id=? AND id=?', state, org, id);
        event = 'Project · ' + state;
      } else if (['submit', 'site', 'close', 'return'].includes(action)) {
        const siteActor = p.site_user === user && a.perms.includes('jobcard.confirm') && !r.pm;
        if (action === 'return') {
          check(
            (p.state === 'Site review' && siteActor) ||
              (['Site review', 'Handover'].includes(p.state) && r.manage),
          );
          needNote();
          await run(
            "UPDATE projects SET state='Active',submitted_by=NULL,site_by=NULL WHERE org_id=? AND id=?",
            org,
            id,
          );
          event = 'Handover returned';
        } else {
          if (action === 'submit') {
            check(r.pm && r.active);
            needNote();
            check(
              p.site_user &&
                p.site_user !== user &&
                (await exists(
                  `SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles role ON role.id=ur.role_id AND (role.org_id=u.org_id OR role.org_id IS NULL)
 JOIN role_permissions rp ON rp.role_id=role.id JOIN permissions g ON g.id=rp.permission_id AND g.key='jobcard.confirm'
 JOIN stations s ON s.org_id=u.org_id AND s.station_manager_id=u.id WHERE u.org_id=? AND u.id=? AND s.id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL AND s.status='ACTIVE' AND s.deleted_at IS NULL`,
                  org,
                  p.site_user,
                  p.station_id,
                )),
              'site',
            );
            await handoverReady();
            await run(
              "UPDATE projects SET state='Site review',submitted_by=? WHERE org_id=? AND id=?",
              user,
              org,
              id,
            );
            event = 'Handover submitted';
            notify(p.site_user);
          } else if (action === 'site') {
            check(p.state === 'Site review' && siteActor && user !== p.submitted_by);
            await handoverReady();
            await run(
              "UPDATE projects SET state='Handover',site_by=? WHERE org_id=? AND id=?",
              user,
              org,
              id,
            );
            event = 'Site accepted';
            await managers();
          } else {
            check(p.state === 'Handover' && r.manage);
            check(user !== p.submitted_by && user !== p.site_by, 'independent');
            check(p.site_by && p.site_by === p.site_user, 'site');
            check(val('confirm') === 'yes', 'handover');
            needNote();
            await handoverReady();
            await run(
              "UPDATE projects SET state='Complete',closed_by=? WHERE org_id=? AND id=?",
              user,
              org,
              id,
            );
            event = 'Project closed';
          }
        }
      } else if (action === 'editCost') {
        check(r.active);
        needNote();
        const amount = money(val('amount'));
        check(amount > 0 && name && name.length <= 120, 'invalid');
        const cost = (
          await run(
            "SELECT task_id,reference,amount_minor FROM project_internal_costs WHERE org_id=? AND project_id=? AND id=? AND maker_id=? AND state='Pending'",
            org,
            id,
            val('cost'),
            user,
          )
        ).rows[0];
        const task = all.find((t) => t.id === cost?.task_id);
        check(task && taskAccess(a, p, task).log);
        check(
          (
            await run(
              "UPDATE project_internal_costs SET reference=?,amount_minor=? WHERE org_id=? AND project_id=? AND id=? AND maker_id=? AND state='Pending'",
              name,
              amount,
              org,
              id,
              val('cost'),
              user,
            )
          ).rowsAffected,
          'stale',
        );
        taskId = task.id;
        reviewCost = val('cost');
        event = 'Cost revised';
        detail =
          String(cost.reference) +
          ' · ' +
          Number(cost.amount_minor) / 100 +
          ' → ' +
          name +
          ' · ' +
          amount / 100 +
          ' · ' +
          note;
        await managers();
      } else if (action === 'approveCost' || action === 'rejectCost') {
        check(r.manage && r.active && a.perms.includes('cost.approve'));
        if (action === 'rejectCost') needNote();
        const state = action === 'approveCost' ? 'Approved' : 'Rejected';
        const item = (
          await run(
            "UPDATE project_internal_costs SET state=?,reviewer_id=? WHERE id=? AND org_id=? AND project_id=? AND maker_id<>? AND state='Pending' RETURNING task_id,maker_id,reference",
            state,
            user,
            val('cost'),
            org,
            id,
            user,
          )
        ).rows[0];
        check(item, 'independent');
        taskId = String(item.task_id);
        event = 'Cost ' + state.toLowerCase();
        notify(String(item.maker_id));
        detail = String(item.reference) + ' ' + note;
      } else if (action === 'task' || action === 'editTask') {
        check(r.active && r.plan);
        const old = all.find((t) => t.id === val('task'));
        if (action === 'editTask') check(old && ['Planned', 'In progress'].includes(old.state));
        else check(!old, 'invalid');
        taskId = old?.id ?? uid();
        validDates(start, end);
        check(start >= p.start_day && end <= p.end_day, 'dates');
        check(name && name.length <= 120, 'invalid');
        const owner = val('owner'),
          worker = val('worker') || null,
          vendor = val('vendor') || null,
          asset = val('asset') || null,
          request = val('request') || null;
        const team = await members(tx, p);
        check(
          team.some((m) => m.id === owner && m.active && m.duty === 'Engineer') &&
            owner !== p.manager_id,
          'member',
        );
        check(
          !!worker !== !!vendor &&
            !(worker && p.delivery === 'Contractor') &&
            !(vendor && p.delivery === 'Internal'),
          'invalid',
        );
        if (worker)
          check(
            worker !== owner &&
              worker !== p.manager_id &&
              team.some((m) => m.id === worker && m.active),
            'member',
          );
        if (vendor)
          check(
            await exists(
              "SELECT 1 FROM contractors WHERE org_id=? AND id=? AND is_prequalified=1 AND deleted_at IS NULL AND status='ACTIVE'",
              org,
              vendor,
            ),
            'order',
          );
        if (asset)
          check(
            await exists(
              "SELECT 1 FROM assets WHERE org_id=? AND id=? AND station_id=? AND deleted_at IS NULL AND status<>'DECOMMISSIONED'",
              org,
              asset,
              p.station_id,
            ),
            'site',
          );
        if (request)
          check(
            await exists(
              "SELECT 1 FROM service_requests WHERE org_id=? AND id=? AND station_id=? AND deleted_at IS NULL AND status NOT IN ('REJECTED','CANCELLED') AND (? IS NULL OR asset_id IS NULL OR asset_id=?)",
              org,
              request,
              p.station_id,
              asset,
              asset,
            ),
            'site',
          );
        if (old) {
          needNote();
          check(
            !old.order_id ||
              failedOrder(old) ||
              (old.contractor_id === vendor &&
                old.asset_id === asset &&
                old.request_id === request),
            'order',
          );
          check(!!vendor === !!old.contractor_id, 'invalid');
          check(
            !all.some(
              (t) =>
                t.state !== 'Cancelled' &&
                t.predecessors?.split(', ').includes(String(old.task_no)) &&
                t.start_day <= end,
            ),
            'dates',
          );
          check(
            !predecessors.length ||
              old.state === 'Planned' ||
              predecessors.every((d) => all.some((t) => t.id === d && t.state === 'Complete')),
            'blocked',
          );
          await run(
            'UPDATE project_tasks SET owner_id=?,worker_id=?,contractor_id=?,asset_id=?,request_id=?,title=?,start_day=?,end_day=?,order_id=? WHERE org_id=? AND project_id=? AND id=?',
            owner,
            worker,
            vendor,
            asset,
            request,
            name,
            start,
            end,
            failedOrder(old) ? null : old.order_id,
            org,
            id,
            taskId,
          );
          await run(
            'DELETE FROM project_dependencies WHERE org_id=? AND project_id=? AND task_id=?',
            org,
            id,
            taskId,
          );
          event = 'Task revised';
        } else {
          await run(
            'INSERT INTO project_tasks(id,org_id,project_id,task_no,title,owner_id,worker_id,contractor_id,request_id,asset_id,start_day,end_day) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            taskId,
            org,
            id,
            all.length + 1,
            name,
            owner,
            worker,
            vendor,
            request,
            asset,
            start,
            end,
          );
          event = 'Task added';
        }
        // Strict finish-before-start ordering also prevents cycles, including on edits.
        for (const dep of new Set(predecessors)) {
          check(
            dep !== taskId &&
              all.some((t) => t.id === dep && t.state !== 'Cancelled' && t.end_day < start),
            'dates',
          );
          await run(
            'INSERT INTO project_dependencies(org_id,project_id,task_id,predecessor_id) VALUES(?,?,?,?)',
            org,
            id,
            taskId,
            dep,
          );
        }
        detail = [name, note].filter(Boolean).join(' · ');
        notify(owner);
        notify(worker);
      } else {
        const t = all.find((t) => t.id === val('task'));
        check(t && r.active);
        taskId = t.id;
        const access = taskAccess(a, p, t);
        if (action === 'link') {
          check(access.link);
          const order = (
            await run(
              `SELECT id,wo_no,request_id,asset_id FROM work_orders w WHERE w.org_id=? AND w.id=? AND w.station_id=? AND w.contractor_id=? AND w.deleted_at IS NULL AND w.status NOT IN ('CANCELLED','CONTRACTOR_REJECTED')
               AND EXISTS (SELECT 1 FROM contractors c WHERE c.org_id=w.org_id AND c.id=w.contractor_id AND c.status='ACTIVE' AND c.deleted_at IS NULL AND c.is_prequalified=1)`,
              org,
              val('order'),
              p.station_id,
              t.contractor_id,
            )
          ).rows[0];
          check(
            order &&
              (!t.request_id || t.request_id === order.request_id) &&
              (!t.asset_id || t.asset_id === order.asset_id),
            'order',
          );
          await run(
            "UPDATE project_tasks SET order_id=?,request_id=?,asset_id=?,state='In progress',progress=10 WHERE id=? AND org_id=?",
            order.id,
            order.request_id,
            order.asset_id,
            t.id,
            org,
          );
          event = 'Work order linked';
          detail = String(order.wo_no);
        } else if (action === 'cost') {
          check(access.log);
          const amount = money(val('amount'));
          check(amount > 0 && name && name.length <= 120, 'invalid');
          reviewCost = uid();
          await run(
            'INSERT INTO project_internal_costs(id,org_id,project_id,task_id,reference,amount_minor,maker_id) VALUES(?,?,?,?,?,?,?)',
            reviewCost,
            org,
            id,
            t.id,
            name,
            amount,
            user,
          );
          event = 'Cost submitted';
          detail = name;
          await managers();
        } else if (action === 'cancelTask') {
          check(access.cancel);
          needNote();
          check(
            !all.some(
              (b) =>
                b.state !== 'Cancelled' && b.predecessors?.split(', ').includes(String(t.task_no)),
            ) &&
              !(await exists(
                "SELECT 1 FROM project_internal_costs WHERE org_id=? AND task_id=? AND state<>'Rejected'",
                org,
                t.id,
              )),
            'blocked',
          );
          await run(
            "UPDATE project_tasks SET state='Cancelled' WHERE org_id=? AND id=?",
            org,
            t.id,
          );
          event = 'Task cancelled';
        } else if (action === 'update' || action === 'finish') {
          check(access.submit || (action === 'update' && access.edit && !t.blocked));
          if (!access.submit) check(!val('minutes'), 'invalid');
          needNote();
          const pct = Number(val('progress')),
            minutes = Number(val('minutes'));
          check(
            Number.isInteger(pct) &&
              pct >= 0 &&
              pct <= 99 &&
              Number.isInteger(minutes) &&
              minutes >= 0 &&
              minutes <= 1000000,
            'invalid',
          );
          const finish = action === 'finish';
          await run(
            'UPDATE project_tasks SET state=?,progress=?,summary=?,minutes=? WHERE org_id=? AND id=?',
            finish ? 'Engineer review' : 'In progress',
            finish ? 95 : pct,
            note,
            val('minutes') ? minutes : t.minutes,
            org,
            t.id,
          );
          event = finish ? 'Work submitted' : 'Progress updated';
          notify(t.owner_id);
        } else if (action === 'inspect' || action === 'accept' || action === 'rework') {
          check(
            action === 'inspect'
              ? access.inspect
              : action === 'accept'
                ? access.sign
                : action === 'rework' && (access.sign || access.inspect),
          );
          needNote();
          check(!t.contractor_id || t.order_state === 'CLOSED', 'order');
          const state =
            action === 'accept'
              ? 'Complete'
              : action === 'inspect'
                ? 'PM review'
                : action === 'rework' && access.sign
                  ? 'Engineer review'
                  : 'In progress';
          await run(
            'UPDATE project_tasks SET state=?,progress=?,approved_by=? WHERE org_id=? AND id=?',
            state,
            state === 'Complete' ? 100 : state === 'PM review' ? 98 : 80,
            state === 'Complete' ? user : null,
            org,
            t.id,
          );
          event =
            action === 'rework'
              ? 'Revision requested'
              : action === 'accept'
                ? 'Milestone accepted'
                : 'Technical review complete';
          notify(t.owner_id);
          if (action === 'rework') notify(t.worker_id);
        } else throw new ProjectError('invalid');
      }
      if (action !== 'settings' && action !== 'changeManager') notify(p.manager_id);
      check(
        (
          await run(
            "UPDATE projects SET version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE org_id=? AND id=? AND version=?",
            org,
            id,
            p.version,
          )
        ).rowsAffected,
        'stale',
      );
    }
    if (upload) {
      check(['update', 'finish', 'submit', 'site', 'inspect', 'rework'].includes(action), 'file');
      await tx.execute(
        insertUpload(org, user, taskId ? 'project_task' : 'project', taskId ?? id, upload),
      );
    }
    await run(
      'INSERT INTO project_events(org_id,project_id,task_id,actor_id,event,note) VALUES(?,?,?,?,?,?)',
      org,
      id,
      taskId,
      user,
      event,
      detail,
    );
    await run(
      "INSERT INTO audit_logs(org_id,actor_user_id,action,entity_type,entity_id,after_json) VALUES(?,?,?,'project',?,?)",
      org,
      user,
      'project.' + action,
      id,
      JSON.stringify({
        ...data,
        project: id,
        task: taskId,
        predecessors,
        attachment: upload?.name,
      }),
    );
    if (!sample)
      for (const recipientId of recipients)
        await enqueue(tx, org, {
          recipientType: 'user',
          recipientId,
          templateKey: reviewCost
            ? 'project.cost.' + reviewCost
            : taskId
              ? 'project.update.' + taskId
              : 'project.update',
          entityType: 'project',
          entityId: id,
          subject: reference + ' · ' + event,
          body: event + '. Open the project register to review.',
        });
    await tx.commit();
    return id;
  } catch (e) {
    await tx.rollback();
    if (e instanceof Error && /UNIQUE constraint failed/i.test(e.message))
      throw new ProjectError('duplicate');
    throw e;
  } finally {
    tx.close();
  }
}
