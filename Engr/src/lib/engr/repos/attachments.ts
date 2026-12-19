import type { Client, InStatement } from '@libsql/client/web';
import type { WorkOrderDetail } from './workOrders';

export const MAX_BYTES = 2 * 1024 * 1024;
// Reject oversized multipart bodies before buffering them. Leave room for the form fields.
export function exceedsUploadLimit(request: Request) {
  return Number(request.headers.get('content-length')) > MAX_BYTES + 64 * 1024;
}

export const JOB_CARD_TYPES = 'application/pdf,image/jpeg,image/png,image/webp';
export const REQUEST_TYPES = JOB_CARD_TYPES + ',video/mp4';

export interface Upload {
  name: string;
  mime: string;
  kind: 'DOCUMENT' | 'PHOTO' | 'VIDEO';
  data: ArrayBuffer;
}

export async function parseUpload(value: unknown, allowVideo = false): Promise<Upload | null> {
  if (!(value instanceof File) || !value.name || !value.size || value.size > MAX_BYTES) return null;
  const data = await value.arrayBuffer();
  const head = new Uint8Array(data, 0, Math.min(data.byteLength, 32));
  const magic = String.fromCharCode(...head);
  const name = Array.from(value.name.replace(/[\x00-\x1f\x7f/\\\u202a-\u202e]/g, '_'))
    .slice(-150)
    .join('');
  if (/\.pdf$/i.test(name) && magic.startsWith('%PDF-'))
    return { name, mime: 'application/pdf', kind: 'DOCUMENT', data };
  if (/\.jpe?g$/i.test(name) && magic.startsWith('\xff\xd8\xff'))
    return { name, mime: 'image/jpeg', kind: 'PHOTO', data };
  if (/\.png$/i.test(name) && magic.startsWith('\x89PNG\r\n\x1a\n'))
    return { name, mime: 'image/png', kind: 'PHOTO', data };
  if (/\.webp$/i.test(name) && magic.startsWith('RIFF') && magic.startsWith('WEBP', 8))
    return { name, mime: 'image/webp', kind: 'PHOTO', data };
  if (allowVideo && /\.mp4$/i.test(name) && magic.startsWith('ftyp', 4))
    return { name, mime: 'video/mp4', kind: 'VIDEO', data };
  return null;
}

export function insertUpload(
  orgId: string,
  userId: string,
  type: 'service_request' | 'work_order_job_card' | 'project' | 'project_task',
  entityId: string,
  upload: Upload,
): InStatement {
  return {
    sql: 'INSERT INTO attachments (org_id, entity_type, entity_id, kind, file_name, mime_type, size_bytes, uploaded_by, file_content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    args: [
      orgId,
      type,
      entityId,
      upload.kind,
      upload.name,
      upload.mime,
      upload.data.byteLength,
      userId,
      upload.data,
    ],
  };
}

export function canUploadJobCard(
  wo: WorkOrderDetail,
  actor: { userId: string; perms: readonly string[] },
) {
  if (!actor.perms.includes('workorder.view') || !actor.perms.includes('jobcard.view'))
    return false;
  const technicianActive = [
    'TECH_ACCEPTED',
    'TECH_ONSITE',
    'IN_PROGRESS',
    'WORK_DONE_PENDING_CONFIRM',
  ].includes(wo.status);
  const contractorActive =
    technicianActive ||
    ['CONTRACTOR_ACCEPTED', 'TECH_ASSIGNED', 'TECH_REJECTED'].includes(wo.status);
  return (
    (contractorActive &&
      actor.userId === wo.contractorPortalUserId &&
      actor.perms.includes('workorder.accept')) ||
    (technicianActive &&
      actor.userId === wo.technicianPortalUserId &&
      actor.perms.includes('jobcard.submit'))
  );
}

export async function listJobCardFiles(db: Client, orgId: string, workOrderId: string) {
  const result = await db.execute({
    sql: "SELECT id, file_name, created_at FROM attachments WHERE org_id = ? AND entity_type = 'work_order_job_card' AND entity_id = ? ORDER BY created_at DESC",
    args: [orgId, workOrderId],
  });
  return result.rows.map((row) => ({
    id: String(row.id),
    name: String(row.file_name),
    createdAt: String(row.created_at),
  }));
}
