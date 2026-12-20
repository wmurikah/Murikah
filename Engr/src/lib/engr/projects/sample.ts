import type { SqlExecutor } from '../notify.ts';
import { addDays, eatDateString } from '../time.ts';
import { employees } from './read.ts';

// This number is reserved per organisation. It is immutable even after a rename.
export const sampleNumber = 'DEMO-001';
export const sampleTitle = 'Solar backup installation';
const plan: [string, number, number, number[]][] = [
  ['Survey the site', 0, 2, []],
  ['Check electrical loads', 0, 3, []],
  ['Prepare the safety plan', 1, 4, []],
  ['Approve the installation layout', 5, 7, [1, 2, 3]],
  ['Install panels and battery bank', 8, 15, [4]],
  ['Test backup power and prepare handover', 16, 20, [5]],
];

function shuffle<T>(items: T[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

// All eligibility checks and inserts use the caller's write transaction.
export async function createSample(
  db: SqlExecutor,
  org: string,
  user: string,
  id: string,
  station: string,
) {
  const [existing] = (
    await db.execute({
      sql: 'SELECT id FROM projects WHERE org_id=? AND project_no=?',
      args: [org, sampleNumber],
    })
  ).rows;
  if (existing) return { existing: String(existing.id) };
  const site = (
    await db.execute({
      sql: `SELECT o.base_currency,s.station_manager_id FROM stations s JOIN organisations o ON o.id=s.org_id WHERE s.org_id=? AND s.id=? AND s.status='ACTIVE' AND s.deleted_at IS NULL`,
      args: [org, station],
    })
  ).rows[0];
  if (!site) return { error: 'site' as const };
  const people = (await employees(db, org)).filter((e) => e.id !== site.station_manager_id);
  const engineers = shuffle([
    ...new Set(people.filter((e) => e.code !== 'INTERNAL_TECHNICIAN').map((e) => e.id)),
  ]);
  const fields = shuffle([
    ...new Set(
      people
        .filter((e) => e.code === 'INTERNAL_TECHNICIAN' && !engineers.includes(e.id))
        .map((e) => e.id),
    ),
  ]);
  if (engineers.length < 2 || engineers.length + fields.length < 3)
    return { error: 'sampleTeam' as const };
  const manager = engineers.shift()!;
  const reviewerCount = Math.min(
    3,
    Math.ceil((engineers.length + fields.length) / 2),
    engineers.length,
  );
  const reviewers = engineers.slice(0, reviewerCount);
  // Use dedicated internal technicians when available. Other project engineers
  // may also execute work, but never review their own submission.
  const workers = shuffle([...fields, ...engineers.slice(reviewers.length)].slice(0, 6));
  const start = eatDateString(new Date());
  const taskIds = plan.map(() => crypto.randomUUID().replaceAll('-', ''));
  await db.execute({
    sql: `INSERT INTO projects(id,org_id,project_no,name,station_id,delivery,start_day,end_day,currency,budget_minor,manager_id,created_by)
    VALUES(?,?,?,?,?,'Internal',?,?,?,150000000,?,?)`,
    args: [
      id,
      org,
      sampleNumber,
      sampleTitle,
      station,
      start,
      addDays(start, 20),
      site.base_currency,
      manager,
      user,
    ],
  });
  const team = [...reviewers, ...workers];
  await db.execute({
    sql:
      'INSERT INTO project_members(org_id,project_id,user_id,duty) VALUES ' +
      team.map(() => '(?,?,?,?)').join(','),
    args: team.flatMap((member) => [
      org,
      id,
      member,
      fields.includes(member) ? 'Internal technician' : 'Engineer',
    ]),
  });
  await db.execute({
    sql:
      'INSERT INTO project_tasks(id,org_id,project_id,task_no,title,owner_id,worker_id,start_day,end_day) VALUES ' +
      plan.map(() => '(?,?,?,?,?,?,?,?,?)').join(','),
    args: plan.flatMap(([title, from, to], i) => [
      taskIds[i],
      org,
      id,
      i + 1,
      title,
      reviewers[i % reviewers.length],
      workers[i % workers.length],
      addDays(start, from),
      addDays(start, to),
    ]),
  });
  const links = plan.flatMap(([, , , after], i) =>
    after.map((n) => [org, id, taskIds[i], taskIds[n - 1]]),
  );
  await db.execute({
    sql:
      'INSERT INTO project_dependencies(org_id,project_id,task_id,predecessor_id) VALUES ' +
      links.map(() => '(?,?,?,?)').join(','),
    args: links.flat(),
  });
  return { manager, team };
}
