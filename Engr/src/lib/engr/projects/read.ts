import type { InValue } from '@libsql/client/web';
import type { SqlExecutor } from '../notify.ts';
import { actorDataScope } from '../auth/dataScope.ts';

export interface Actor {
  orgId: string;
  userId: string;
  roles: readonly string[];
  perms: readonly string[];
}
export function rights(a: Actor) {
  const scope = actorDataScope(a.roles);
  const org = scope === 'org',
    has = (p: string) => a.perms.includes(p),
    role = (...codes: string[]) => a.roles.some((r) => codes.includes(r));
  const manage =
    org &&
    role('ENGINEERING_MANAGER', 'OWNER', 'ADMIN') &&
    has('engineer_assignments.manage') &&
    has('workorder.view');
  const engineer =
    org && role('ENGINEER', 'ENGINEERING_MANAGER', 'OWNER', 'ADMIN') && has('workorder.view');
  const field = org && role('INTERNAL_TECHNICIAN');
  const site = scope === 'station' && has('jobcard.confirm');
  const external = (scope === 'contractor' || scope === 'technician') && has('workorder.view');
  const finance = org && role('FINANCIAL_CONTROLLER') && has('cost.view');
  const viewer = org && role('VIEWER') && has('reports.view') && !engineer && !field;
  return {
    manage,
    engineer,
    field,
    site,
    external,
    finance,
    viewer,
    scope,
    allowed: manage || engineer || field || site || external || finance || viewer,
  };
}
export async function rows<T>(db: SqlExecutor, sql: string, ...args: InValue[]): Promise<T[]> {
  return (await db.execute({ sql, args })).rows as unknown as T[];
}
export type Project = {
  id: string;
  org_id: string;
  name: string;
  project_no: string;
  station_id: string;
  station: string;
  site_user: string | null;
  site_name: string | null;
  manager_id: string;
  manager: string;
  state: string;
  version: number;
  start_day: string;
  end_day: string;
  currency: string;
  budget_minor: number;
  delivery: string;
  site_by: string | null;
  submitted_by: string | null;
  created_by: string;
};
export type Task = {
  id: string;
  project_id: string;
  task_no: number;
  title: string;
  owner_id: string;
  owner: string;
  worker_id: string | null;
  worker: string | null;
  contractor_id: string | null;
  contractor: string | null;
  asset_id: string | null;
  asset: string | null;
  order_id: string | null;
  wo_no: string | null;
  order_state: string | null;
  request_id: string | null;
  request_no: string | null;
  rfq_id: string | null;
  lpo_id: string | null;
  tech: string | null;
  start_day: string;
  end_day: string;
  state: string;
  summary: string | null;
  minutes: number;
  progress: number;
  blocked: number;
  predecessors: string | null;
};
export type Option = { id: string; name: string };
export type Member = Option & { duty: string; active: number };
export const employeeSql = `SELECT DISTINCT u.id,u.full_name name,r.code FROM users u JOIN user_roles ur ON ur.user_id=u.id
 JOIN roles r ON r.id=ur.role_id AND (r.org_id IS NULL OR r.org_id=u.org_id)
 WHERE u.org_id=? AND u.status='ACTIVE' AND u.deleted_at IS NULL
 AND ((r.code IN ('ENGINEER','ENGINEERING_MANAGER','OWNER','ADMIN') AND EXISTS
 (SELECT 1 FROM role_permissions rp JOIN permissions g ON g.id=rp.permission_id WHERE rp.role_id=r.id AND g.key='workorder.view'))
 OR r.code='INTERNAL_TECHNICIAN')
 AND NOT EXISTS(SELECT 1 FROM user_roles x JOIN roles y ON x.role_id=y.id WHERE x.user_id=u.id AND y.code IN ('CONTRACTOR','TECHNICIAN','STATION_MANAGER'))`;
export const employees = (db: SqlExecutor, org: string) =>
  rows<Option & { code: string }>(db, employeeSql + ' ORDER BY name', org);
export const stations = (db: SqlExecutor, org: string) =>
  rows<Option>(
    db,
    "SELECT id,name FROM stations WHERE org_id=? AND deleted_at IS NULL AND status='ACTIVE' ORDER BY name",
    org,
  );
export function members(db: SqlExecutor, p: Project) {
  return rows<Member>(
    db,
    `SELECT u.id,u.full_name name,m.duty,EXISTS(SELECT 1 FROM (${employeeSql}) eligible WHERE eligible.id=m.user_id AND (m.duty='Internal technician' OR eligible.code<>'INTERNAL_TECHNICIAN')) active
 FROM project_members m JOIN users u ON u.id=m.user_id AND u.org_id=m.org_id WHERE m.org_id=? AND m.project_id=? ORDER BY m.duty,name`,
    p.org_id,
    p.org_id,
    p.id,
  );
}
function taskScope(a: Actor) {
  const r = rights(a);
  if (r.external) {
    const vendor = r.scope === 'contractor';
    return [
      `EXISTS(SELECT 1 FROM work_orders w JOIN ${vendor ? 'contractors' : 'technicians'} v ON v.id=w.${vendor ? 'contractor' : 'technician'}_id AND v.org_id=w.org_id WHERE w.id=t.order_id AND w.org_id=t.org_id AND w.deleted_at IS NULL AND w.status<>'CREATED' AND v.deleted_at IS NULL AND v.status='ACTIVE' AND v.portal_user_id=?)`,
      [a.userId],
    ] as const;
  }
  if (r.field && !r.engineer && !r.manage && !r.finance)
    return [
      't.worker_id=? AND EXISTS (SELECT 1 FROM project_members m WHERE m.org_id=t.org_id AND m.project_id=t.project_id AND m.user_id=t.worker_id)',
      [a.userId],
    ] as const;
  return ['1', []] as const;
}
function projectScope(a: Actor) {
  const r = rights(a);
  if (!r.allowed) return { access: '0', args: [] };
  const [filter, params] = taskScope(a);
  let access = '1';
  let args: string[] = [];
  if (r.site) {
    access = "s.station_manager_id=? AND s.deleted_at IS NULL AND s.status='ACTIVE'";
    args = [a.userId];
  } else if (r.external || filter !== '1') {
    access = `EXISTS(SELECT 1 FROM project_tasks t WHERE t.org_id=p.org_id AND t.project_id=p.id AND ${filter})`;
    args = [...params];
  } else if (!r.manage && !r.viewer && !r.finance) {
    access =
      '(p.manager_id=? OR EXISTS(SELECT 1 FROM project_members m WHERE m.org_id=p.org_id AND m.project_id=p.id AND m.user_id=?))';
    args = [a.userId, a.userId];
  }
  return { access, args };
}
export async function projects(db: SqlExecutor, a: Actor, id?: string) {
  const { access, args } = projectScope(a);
  return rows<Project>(
    db,
    `SELECT p.*,s.name station,s.station_manager_id site_user,sm.full_name site_name,u.full_name manager
 FROM projects p JOIN stations s ON s.org_id=p.org_id AND s.id=p.station_id
 JOIN users u ON u.id=p.manager_id AND u.org_id=p.org_id LEFT JOIN users sm ON sm.id=s.station_manager_id AND sm.org_id=p.org_id
 WHERE p.org_id=? AND ${access} ${id ? 'AND p.id=?' : ''} ORDER BY p.updated_at DESC,p.project_no DESC`,
    a.orgId,
    ...args,
    ...(id ? [id] : []),
  );
}
export function canAdministerProjectRoles(a: Actor) {
  return rights(a).manage && (a.perms.includes('roles.view') || a.perms.includes('roles.manage'));
}

export function canEditTeam(state: string) {
  return state === 'Active' || state === 'On hold';
}

export async function projectRoleChoices(db: SqlExecutor, a: Actor) {
  if (!canAdministerProjectRoles(a)) return null;
  const installed = await db.execute(
    "SELECT 1 FROM sqlite_schema WHERE name='projects' AND type='table'",
  );
  if (!installed.rows.length) return undefined;
  return (await projects(db, a)).filter((p) => canEditTeam(p.state));
}

export function tasks(db: SqlExecutor, a: Actor, projectId?: string) {
  const [filter, params] = taskScope(a);
  const { access, args } = projectScope(a);
  return rows<Task>(
    db,
    `SELECT t.*,u.full_name owner,emp.full_name worker,c.name contractor,w.wo_no,w.status order_state,w.lpo_id,q.rfq_id,
 tech.full_name tech,sr.request_no,asset.tag asset,
 (SELECT group_concat(b.task_no,', ') FROM project_dependencies d JOIN project_tasks b ON b.id=d.predecessor_id AND b.org_id=d.org_id WHERE d.task_id=t.id) predecessors,
 EXISTS(SELECT 1 FROM project_dependencies d JOIN project_tasks b ON b.id=d.predecessor_id AND b.org_id=d.org_id WHERE d.task_id=t.id AND b.state<>'Complete') blocked
 FROM project_tasks t JOIN projects p ON p.org_id=t.org_id AND p.id=t.project_id JOIN stations s ON s.org_id=p.org_id AND s.id=p.station_id JOIN users u ON u.org_id=t.org_id AND u.id=t.owner_id
 LEFT JOIN users emp ON emp.org_id=t.org_id AND emp.id=t.worker_id
 LEFT JOIN contractors c ON c.org_id=t.org_id AND c.id=t.contractor_id
 LEFT JOIN work_orders w ON w.id=t.order_id AND w.org_id=t.org_id AND w.deleted_at IS NULL
 LEFT JOIN quotes q ON q.id=w.quote_id AND q.org_id=t.org_id
 LEFT JOIN technicians tech ON tech.id=w.technician_id AND tech.org_id=t.org_id
 LEFT JOIN service_requests sr ON sr.id=t.request_id AND sr.org_id=t.org_id
 LEFT JOIN assets asset ON asset.id=t.asset_id AND asset.org_id=t.org_id
 WHERE t.org_id=? AND ${access} AND ${filter} ${projectId ? 'AND t.project_id=?' : ''} ORDER BY t.task_no`,
    a.orgId,
    ...args,
    ...params,
    ...(projectId ? [projectId] : []),
  );
}
export function permissions(a: Actor, p: Project) {
  const r = rights(a),
    pm = r.engineer && p.manager_id === a.userId;
  const plan = r.manage || pm;
  return {
    ...r,
    pm,
    plan,
    financial: plan || r.finance,
    active: p.state === 'Active',
    final: ['Complete', 'Cancelled'].includes(p.state),
  };
}
export const failedOrder = (t: Task) =>
  ['CANCELLED', 'CONTRACTOR_REJECTED'].includes(t.order_state ?? '');
export function taskAccess(a: Actor, p: Project, t: Task) {
  const r = permissions(a, p),
    owner = t.owner_id === a.userId && r.engineer,
    worker = t.worker_id === a.userId && (r.field || r.engineer);
  const live = r.active && !['Cancelled', 'Complete'].includes(t.state),
    ready = live && !t.blocked;
  const working = ['Planned', 'In progress'].includes(t.state);
  return {
    edit: live && (r.plan || owner) && working,
    link:
      ready &&
      (r.plan || owner) &&
      working &&
      !!t.contractor_id &&
      (!t.order_id || failedOrder(t)) &&
      a.perms.includes('workorder.view'),
    submit: ready && working && worker,
    log:
      r.active &&
      t.state !== 'Cancelled' &&
      !t.blocked &&
      !!t.worker_id &&
      (worker || owner || r.pm),
    inspect:
      ready &&
      owner &&
      ((t.state === 'Engineer review' && !worker) || (working && t.order_state === 'CLOSED')),
    sign: ready && r.pm && t.state === 'PM review' && !worker && !owner,
    cancel: live && r.plan && (!t.order_id || failedOrder(t)) && working,
  };
}
export function choices(db: SqlExecutor, p: Project) {
  const list = (sql: string) => rows<Option>(db, sql, p.org_id, p.station_id);
  return Promise.all([
    list(
      "SELECT id,tag||' · '||name name FROM assets WHERE org_id=? AND station_id=? AND status<>'DECOMMISSIONED' AND deleted_at IS NULL ORDER BY tag",
    ),
    list(
      "SELECT id,request_no||' · '||substr(issue,1,70) name FROM service_requests WHERE org_id=? AND station_id=? AND deleted_at IS NULL AND status NOT IN ('CANCELLED','REJECTED') ORDER BY created_at DESC",
    ),
    rows<Option>(
      db,
      "SELECT id,name FROM contractors WHERE org_id=? AND status='ACTIVE' AND deleted_at IS NULL AND is_prequalified=1 ORDER BY name",
      p.org_id,
    ),
    rows<Option & { contractor_id: string; request_id: string | null; asset_id: string | null }>(
      db,
      `SELECT w.id,w.wo_no||' · '||c.name name,w.contractor_id,w.request_id,w.asset_id FROM work_orders w JOIN contractors c ON c.org_id=w.org_id AND w.contractor_id=c.id
 WHERE w.org_id=? AND w.station_id=? AND c.status='ACTIVE' AND c.deleted_at IS NULL AND c.is_prequalified=1 AND w.deleted_at IS NULL AND w.status NOT IN ('CONTRACTOR_REJECTED','CANCELLED') AND NOT EXISTS(SELECT 1 FROM project_tasks t WHERE t.org_id=w.org_id AND t.order_id=w.id) ORDER BY w.wo_no DESC`,
      p.org_id,
      p.station_id,
    ),
  ]);
}
export function events(db: SqlExecutor, p: Project) {
  return rows<{ event: string; name: string; note: string; created_at: string; task_no: number }>(
    db,
    `SELECT e.event,e.note,e.created_at,u.full_name name,t.task_no FROM project_events e JOIN users u ON u.id=e.actor_id LEFT JOIN project_tasks t ON t.id=e.task_id WHERE e.org_id=? AND e.project_id=? ORDER BY e.id DESC`,
    p.org_id,
    p.id,
  );
}
export function documents(db: SqlExecutor, p: Project) {
  return rows<Option & { entity_id: string }>(
    db,
    `SELECT id,file_name name,entity_id FROM attachments WHERE org_id=? AND ((entity_type='project' AND entity_id=?) OR (entity_type='project_task' AND entity_id IN(SELECT id FROM project_tasks WHERE org_id=? AND project_id=?))) ORDER BY created_at`,
    p.org_id,
    p.id,
    p.org_id,
    p.id,
  );
}
export async function canReadFile(db: SqlExecutor, a: Actor, type: string, id: string) {
  const pid =
    type === 'project'
      ? id
      : (
          await rows<{ project_id: string }>(
            db,
            'SELECT project_id FROM project_tasks WHERE org_id=? AND id=?',
            a.orgId,
            id,
          )
        )[0]?.project_id;
  if (!pid) return false;
  const p = (await projects(db, a, pid))[0];
  if (!p) return false;
  const r = permissions(a, p);
  if (r.external || r.viewer || (!r.engineer && !r.field && !r.manage && !r.site)) return false;
  if (type === 'project') return r.plan || r.site;
  return (await tasks(db, a, p.id)).some(
    (t) => t.id === id && (r.plan || r.site || t.owner_id === a.userId || t.worker_id === a.userId),
  );
}

export async function relatedTasks(
  db: SqlExecutor,
  a: Actor,
  kind: 'request' | 'order',
  id: string,
) {
  if (
    !rights(a).allowed ||
    !(await db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_tasks'"))
      .rows.length
  )
    return [];
  const { access, args } = projectScope(a);
  const [filter, params] = taskScope(a);
  return rows<{ id: string; project_id: string; project_no: string; title: string }>(
    db,
    `
 SELECT t.id,t.project_id,p.project_no,t.title FROM project_tasks t
 JOIN projects p ON p.id=t.project_id AND p.org_id=t.org_id
 JOIN stations s ON s.id=p.station_id AND s.org_id=p.org_id
 WHERE t.org_id=? AND t.${kind === 'request' ? 'request_id' : 'order_id'}=? AND ${access} AND ${filter}
 ORDER BY p.project_no,t.task_no`,
    a.orgId,
    id,
    ...args,
    ...params,
  );
}

// Classify records already returned by the authorised operational queue. Never
// disclose a project number or assignment through another module's list.
export async function projectWorkIds(
  db: SqlExecutor,
  org: string,
  kind: 'request' | 'order',
  records: readonly { id: string }[],
) {
  const ids = new Set<string>();
  if (
    !records.length ||
    !(await db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_tasks'"))
      .rows.length
  )
    return ids;
  const column = kind === 'request' ? 'request_id' : 'order_id';
  const linked = await rows<{ id: string }>(
    db,
    `SELECT DISTINCT t.${column} id FROM project_tasks t
 WHERE t.org_id=? AND t.${column} IN (SELECT value FROM json_each(?))`,
    org,
    JSON.stringify(records.map((r) => r.id)),
  );
  for (const row of linked) ids.add(row.id);
  return ids;
}
