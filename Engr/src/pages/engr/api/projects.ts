import type { APIRoute } from 'astro';
import { getDb } from '@engr/db';
import { getEngrEnv } from '@engr/env';
import { requireFreshMfa } from '@engr/auth/sensitiveAction';
import { exceedsUploadLimit, parseUpload } from '@engr/repos/attachments';
import { changeProject, ProjectError } from '@engr/projects/write';
import { jsonResponse, wantsJson } from '@engr/workflow/respond';
export const prerender = false;
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const actor = locals.engr;
  if (!actor) return jsonResponse({ error: 'unauthorised' }, 401);
  let path = '/projects',
    tab = '';
  const fail = (code: string, status: number) =>
    wantsJson(request)
      ? jsonResponse({ error: code }, status)
      : redirect(path + '?error=' + code + tab, 303);
  if (exceedsUploadLimit(request)) return fail('file', 413);
  const form = await request.formData().catch(() => null);
  if (!form) return fail('invalid', 422);
  const input: Record<string, string> = {};
  for (const field of [
    'action',
    'project',
    'task',
    'note',
    'name',
    'manager',
    'station',
    'start',
    'end',
    'delivery',
    'budget',
    'version',
    'member',
    'duty',
    'owner',
    'worker',
    'vendor',
    'asset',
    'request',
    'order',
    'progress',
    'minutes',
    'amount',
    'cost',
    'confirm',
  ]) {
    const v = form.get(field);
    if (typeof v === 'string') input[field] = v;
  }
  if (/^[a-f0-9]{32}$/.test(input.project ?? '')) path += '/' + input.project;
  const action = input.action?.trim();
  if (input.project || action === 'create') {
    tab =
      '&tab=' +
      (['create', 'settings', 'changeManager', 'addMember', 'removeMember'].includes(action)
        ? 'team'
        : ['approveCost', 'rejectCost', 'editCost'].includes(action) && !input.task
          ? 'costs'
          : ['close', 'pause', 'resume', 'submit', 'site', 'return', 'cancelProject'].includes(
                action,
              )
            ? 'handover'
            : 'tasks');
    if (tab === '&tab=tasks' && /^[a-f0-9]{32}$/.test(input.task ?? '')) tab += '#t-' + input.task;
  }
  if (
    [
      'create',
      'sample',
      'settings',
      'changeManager',
      'addMember',
      'removeMember',
      'cancelProject',
      'approveCost',
      'rejectCost',
      'close',
      'pause',
      'resume',
      'link',
      'cancelTask',
    ].includes(input.action?.trim())
  ) {
    const gate = requireFreshMfa(request, locals);
    if (gate) return gate;
  }
  const file = form.get('file');
  const upload = file instanceof File && file.size ? await parseUpload(file) : null;
  if (file instanceof File && file.size && !upload) return fail('file', 422);
  try {
    const id = await changeProject(
      await getDb(getEngrEnv(), locals),
      actor,
      input,
      upload,
      form.getAll('after').map(String),
    );
    return wantsJson(request)
      ? jsonResponse({ ok: true, id }, 200)
      : redirect('/projects/' + id + '?saved=1' + tab, 303);
  } catch (e) {
    if (e instanceof ProjectError)
      return fail(e.code, e.code === 'denied' ? 403 : e.code === 'stale' ? 409 : 422);
    throw e;
  }
};
