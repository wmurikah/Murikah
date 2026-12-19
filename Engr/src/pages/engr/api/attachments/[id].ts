import { canReadFile } from '@engr/projects/read';
export const prerender = false;

import type { APIRoute } from 'astro';
import { getEngrEnv } from '@engr/env';
import { getDb } from '@engr/db';
import { actorDataScope } from '@engr/auth/dataScope';
import { getRequestById } from '@engr/repos/requests';
import { getWorkOrderForActor } from '@engr/repos/workOrders';

export const GET: APIRoute = async ({ params, locals }) => {
  const actor = locals.engr;
  if (!actor) return new Response(null, { status: 401 });
  const missing = () => new Response(null, { status: 404 });
  if (!params.id) return missing();
  const db = await getDb(getEngrEnv(), locals);
  const args = [actor.orgId, params.id];
  const meta = await db.execute({
    sql: 'SELECT entity_type, entity_id FROM attachments WHERE org_id = ? AND id = ?',
    args,
  });
  const row = meta.rows[0];
  if (!row) return missing();
  const scope = actorDataScope(actor.roles);
  const id = String(row.entity_id);
  if (row.entity_type === 'service_request') {
    if (!actor.perms.includes('requests.view') || (scope !== 'station' && scope !== 'org'))
      return missing();
    if (
      !(await getRequestById(db, actor.orgId, id, scope === 'station' ? actor.userId : undefined))
    )
      return missing();
  } else if (row.entity_type === 'work_order_job_card') {
    if (!actor.perms.includes('workorder.view') || !actor.perms.includes('jobcard.view'))
      return missing();
    if (!(await getWorkOrderForActor(db, actor.orgId, id, scope, actor.userId))) return missing();
  } else if (row.entity_type === 'project' || row.entity_type === 'project_task') {
    if (!(await canReadFile(db, actor, row.entity_type, id))) return missing();
  } else return missing();

  const result = await db.execute({
    sql: 'SELECT file_name, mime_type, file_content FROM attachments WHERE org_id = ? AND id = ? AND entity_type = ? AND entity_id = ?',
    args: [...args, row.entity_type, id],
  });
  const file = result.rows[0];
  const data: unknown = file?.file_content;
  if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) return missing();
  const filename = encodeURIComponent(String(file.file_name)).replace(/'/g, '%27');
  return new Response(data instanceof ArrayBuffer ? data : new Uint8Array(data), {
    headers: {
      'Content-Type': String(file.mime_type),
      'Content-Disposition': "attachment; filename*=UTF-8''" + filename,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
    },
  });
};
