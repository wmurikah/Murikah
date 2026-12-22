import {
  projects,
  permissions,
  taskAccess,
  tasks,
  rows,
  rights,
  type Actor,
  type Task,
  type Project,
} from './read.ts';
import { sampleNumber } from './sample.ts';
import type { SqlExecutor } from '../notify.ts';
export function next(a: Actor, p: Project, t: Task) {
  const access = taskAccess(a, p, t);
  if (access.submit) return 'Update work';
  if (access.inspect) return 'Review work';
  if (access.sign) return 'Accept milestone';
  if (access.link) return 'Link order';
  return '';
}
export async function projectActions(db: SqlExecutor, a: Actor) {
  const r = rights(a);
  if (!r.allowed || r.external || r.viewer || (!r.manage && !r.engineer && !r.field && !r.site))
    return [];
  // Existing queues remain usable during the migration rollout.
  if (
    !(await db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'")).rows
      .length
  )
    return [];
  const visible = (await projects(db, a)).filter((p) => p.project_no !== sampleNumber);
  const result: {
    action: string;
    label: string;
    href: string;
    task: { owner: string; action: string; status: string; due: string; escalation: string };
  }[] = [];
  if (!visible.length) return result;
  const assigned = await tasks(db, a);
  const costs =
    r.manage && a.perms.includes('cost.approve')
      ? await rows<{ id: string; project_id: string; reference: string }>(
          db,
          "SELECT id,project_id,reference FROM project_internal_costs WHERE org_id=? AND state='Pending' AND maker_id<>?",
          a.orgId,
          a.userId,
        )
      : [];
  for (const p of visible) {
    const x = permissions(a, p);
    const add = (action: string, name: string, status: string, end: string, path: string) =>
      result.push({
        action,
        label: p.project_no + ' · ' + name,
        href: '/projects/' + p.id + path,
        task: {
          owner: 'You',
          action,
          status,
          due: end + 'T23:59:59+03:00',
          escalation: 'Engineering manager',
        },
      });
    if (
      p.state === 'Site review' &&
      p.site_user === a.userId &&
      a.perms.includes('jobcard.confirm') &&
      !x.pm
    )
      add('Review site', p.name, p.state, p.end_day, '?tab=handover');
    if (p.state === 'Handover' && r.manage && ![p.site_by, p.submitted_by].includes(a.userId))
      add('Review closure', p.name, p.state, p.end_day, '?tab=handover');
    if (!x.active) continue;
    const items = assigned.filter((t) => t.project_id === p.id && t.state !== 'Cancelled');
    for (const t of items) {
      const action = next(a, p, t);
      if (action) add(action, t.title, t.state, t.end_day, '?tab=tasks#t-' + t.id);
    }
    for (const c of costs.filter((c) => c.project_id === p.id))
      add('Review cost', c.reference, 'Pending', p.end_day, '?tab=costs#cost-' + c.id);
    if (x.pm && items.length && items.every((t) => t.state === 'Complete'))
      add('Prepare handover', p.name, p.state, p.end_day, '?tab=handover');
  }
  return result;
}
