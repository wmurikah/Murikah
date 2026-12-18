import { eatParts } from '../time.ts';
/**
 * Service request queries, every one scoped by org_id. The org id is supplied
 * by the caller from the verified session (locals.engr.orgId), never from the
 * request. Nothing here formats money; there is none on this table.
 */
import type { Client } from '@libsql/client/web';
import { insertUpload, type Upload } from './attachments.ts';
import { requestActions } from './navigationPending.ts';
import type { StationPin } from '../stationPin.ts';

export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export const PRIORITIES: Priority[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export interface QueueRow {
  engineer: string|null;
  id: string;
  requestNo: string;
  stationName: string;
  issue: string;
  priority: string;
  status: string;
  createdAt: string;
}

export interface StationOption {
  id: string;
  code: string;
  name: string;
}

export interface CategoryOption {
  id: string;
  code: string;
  name: string;
}

export interface RequestDetail extends StationPin {
  stationId: string;
  rejectionReason: string | null;
  followUpTo: string | null;
  id: string;
  requestNo: string;
  stationName: string;
  assetName: string | null;
  categoryName: string | null;
  assignedEngineerName: string | null;
  raisedBy: string;
  issue: string;
  natureOfBreakdown: string | null;
  priority: string;
  status: string;
  isRepeatCall: boolean;
  createdAt: string;
}

export interface AssetOption {
  id: string;
  stationId: string;
  categoryId: string | null;
  label: string;
}

export interface RequestAttachment {
  hasFile: boolean;
  id: string;
  kind: string;
  fileName: string;
  fileUrl: string | null;
}

export interface CreateRequestInput {
  followUpTo?: string;
  upload?: Upload | null;
  orgId: string;
  raisedBy: string;
  stationId: string;
  categoryId: string | null;
  assetId: string | null;
  issue: string;
  natureOfBreakdown: string | null;
  priority: Priority;
  isRepeatCall: boolean;
  /** The engineer in charge, routed at intake, or null to leave the request open. */
  assignedEngineerId?: string | null;
}

export interface CreatedRequest {
  id: string;
  requestNo: string;
}

export type RequestView = 'all' | 'open' | 'action' | 'progress' | 'history';
export async function listQueue(
  db: Client,
  orgId: string,
  engineerId: string,
  scope: 'mine' | 'all',
  limit = -1,
  filters: {
    priority?: string;
    station?: string;
    from?: string;
    to?: string;
    view?: RequestView;
    perms?: readonly string[];
    stationManagerId?: string;
  } = {},
): Promise<QueueRow[]> {
  const stationManagerId = filters.stationManagerId;
  const mine = scope === 'mine' && !stationManagerId;
  const dated = Boolean(filters.from || filters.to);
  const args: (string | number)[] = [orgId];
  const view = filters.view ?? (dated ? 'all' : 'open');
  let where = 'sr.org_id = ? AND sr.deleted_at IS NULL';
  if (view !== 'all') {
    where += ` AND sr.status ${view === 'history' ? '' : 'NOT'} IN ('CLOSED','CANCELLED','REJECTED')`;
    if (view === 'action' || view === 'progress') {
      const actions = requestActions(engineerId, stationManagerId ? [] : (filters.perms ?? []));
      where += ` AND ${view === 'progress' ? 'NOT' : ''} (${actions.sql})`;
      args.push(...actions.args);
    }
  }
  if (mine) {
    where += ' AND sr.assigned_engineer_id = ?';
    args.push(engineerId);
  }
  if (stationManagerId) {
    where += ' AND s.station_manager_id = ?';
    args.push(stationManagerId);
  }
  if (filters.priority) {
    where += ' AND sr.priority = ?';
    args.push(filters.priority);
  }
  if (filters.station) {
    where += ' AND sr.station_id = ?';
    args.push(filters.station);
  }
  if (filters.from) {
    where += " AND date(sr.created_at, '+3 hours') >= ?";
    args.push(filters.from);
  }
  if (filters.to) {
    where += " AND date(sr.created_at, '+3 hours') < ?";
    args.push(filters.to);
  }
  args.push(limit);
  const res = await db.execute({
    sql: `SELECT sr.id AS id, sr.request_no AS request_no, sr.issue AS issue,
                 sr.priority AS priority, sr.status AS status, sr.created_at AS created_at,
                 (SELECT full_name FROM users WHERE id=sr.assigned_engineer_id AND org_id=sr.org_id AND deleted_at IS NULL AND status='ACTIVE') AS engineer,
                 s.name AS station_name
            FROM service_requests sr
            JOIN stations s ON s.id = sr.station_id AND s.org_id = sr.org_id
           WHERE ${where}
        ORDER BY CASE sr.priority
                   WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1
                   WHEN 'MEDIUM' THEN 2 ELSE 3 END,
                 sr.created_at ASC, sr.id
           LIMIT ?`,
    args,
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    requestNo: String(row.request_no),
    stationName: String(row.station_name),
    engineer:row.engineer==null?null:String(row.engineer),
    issue: String(row.issue),
    priority: String(row.priority),
    status: String(row.status),
    createdAt: String(row.created_at),
  }));
}

export async function listStations(
  db: Client,
  orgId: string,
  stationManagerId?: string,
): Promise<StationOption[]> {
  const res = await db.execute({
    sql: `SELECT id, code, name FROM stations
           WHERE org_id = ? AND deleted_at IS NULL AND status = 'ACTIVE'
             AND (? IS NULL OR station_manager_id = ?)
        ORDER BY name`,
    args: [orgId, stationManagerId ?? null, stationManagerId ?? null],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
  }));
}

export async function listAssetCategories(db: Client, orgId: string): Promise<CategoryOption[]> {
  const res = await db.execute({
    sql: `SELECT id, code, name FROM asset_categories WHERE org_id = ? ORDER BY name`,
    args: [orgId],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
  }));
}

// Assets an intake can point at, labelled with tag, name and station.
export async function listAssetOptions(
  db: Client,
  orgId: string,
  stationManagerId?: string,
): Promise<AssetOption[]> {
  const res = await db.execute({
    sql: `SELECT a.id AS id, a.station_id AS station_id, a.category_id, a.tag AS tag, a.name AS name, s.name AS station_name
            FROM assets a
            JOIN stations s ON s.id = a.station_id AND s.org_id = a.org_id
           WHERE a.org_id = ? AND a.deleted_at IS NULL
             AND (? IS NULL OR s.station_manager_id = ?)
        ORDER BY s.name, a.name`,
    args: [orgId, stationManagerId ?? null, stationManagerId ?? null],
  });
  return res.rows.map((r) => ({
    id: String(r.id),
    stationId: String(r.station_id),
    categoryId: r.category_id == null ? null : String(r.category_id),
    label: `${String(r.tag)} - ${String(r.name)} (${String(r.station_name)})`,
  }));
}

// Attachments recorded against a request (photos or videos of the fault).
export async function listRequestAttachments(
  db: Client,
  orgId: string,
  requestId: string,
): Promise<RequestAttachment[]> {
  const res = await db.execute({
    sql: `SELECT id, kind, file_name, file_url, file_content IS NOT NULL AS has_file FROM attachments
           WHERE org_id = ? AND entity_type = 'service_request' AND entity_id = ?
        ORDER BY created_at`,
    args: [orgId, requestId],
  });
  return res.rows.map((r) => ({
    id: String(r.id),
    kind: String(r.kind),
    fileName: String(r.file_name),
    hasFile: Number(r.has_file) === 1,
    fileUrl: r.file_url == null ? null : String(r.file_url),
  }));
}

export async function getRequestById(
  db: Client,
  orgId: string,
  id: string,
  stationManagerId?: string,
): Promise<RequestDetail | null> {
  const res = await db.execute({
    sql: `SELECT sr.id AS id, sr.request_no AS request_no, sr.issue AS issue,
                 sr.nature_of_breakdown AS nature_of_breakdown, sr.priority AS priority,
                 sr.status AS status, sr.is_repeat_call AS is_repeat_call, sr.raised_by, sr.station_id, sr.rejection_reason,
                 (SELECT json_extract(after_json,'$.follow_up_to') FROM audit_logs
                    WHERE org_id = sr.org_id AND entity_type = 'service_request' AND entity_id = sr.id
                    AND action = 'requests.create' AND json_valid(after_json) LIMIT 1) AS follow_up_to,
                 sr.created_at AS created_at, s.name AS station_name, s.latitude, s.longitude,
                 a.tag AS asset_tag, a.name AS asset_name,
                 c.name AS category_name, e.full_name AS engineer_name
            FROM service_requests sr
            JOIN stations s ON s.id = sr.station_id AND s.org_id = sr.org_id
            LEFT JOIN assets a ON a.id = sr.asset_id
            LEFT JOIN asset_categories c ON c.id = sr.category_id
            LEFT JOIN users e ON e.id = sr.assigned_engineer_id
           WHERE sr.org_id = ? AND sr.id = ? AND sr.deleted_at IS NULL
             AND (? IS NULL OR s.station_manager_id = ?)
           LIMIT 1`,
    args: [orgId, id, stationManagerId ?? null, stationManagerId ?? null],
  });
  const row = res.rows[0];
  if (!row) return null;
  const assetName =
    row.asset_name == null
      ? null
      : row.asset_tag == null
        ? String(row.asset_name)
        : `${String(row.asset_tag)} - ${String(row.asset_name)}`;
  return {
    id: String(row.id),
    requestNo: String(row.request_no),
    stationName: String(row.station_name),
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude),
    assetName,
    categoryName: row.category_name == null ? null : String(row.category_name),
    assignedEngineerName: row.engineer_name == null ? null : String(row.engineer_name),
    stationId: String(row.station_id),
    rejectionReason:
      row.status === 'REJECTED' && row.rejection_reason ? String(row.rejection_reason) : null,
    followUpTo: row.follow_up_to ? String(row.follow_up_to) : null,
    raisedBy: String(row.raised_by),
    issue: String(row.issue),
    natureOfBreakdown: row.nature_of_breakdown === null ? null : String(row.nature_of_breakdown),
    priority: String(row.priority),
    status: String(row.status),
    isRepeatCall: Number(row.is_repeat_call) === 1,
    createdAt: String(row.created_at),
  };
}

// True when a write failed because a UNIQUE constraint (here org_id, request_no)
// was violated, so the caller can retry with the next sequence number.
function isUniqueViolation(err: unknown): boolean {
  const text = String(err instanceof Error ? err.message : err);
  return text.includes('UNIQUE') || text.includes('SQLITE_CONSTRAINT');
}

async function countForYear(db: Client, orgId: string, year: number): Promise<number> {
  const res = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM service_requests WHERE org_id = ? AND request_no LIKE ?`,
    args: [orgId, `SR-${year}-%`],
  });
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Create a service request and write its audit_logs row atomically. The request
 * number is SR-{year}-{sequence}, unique per org. If two requests race for the
 * same number the UNIQUE (org_id, request_no) constraint rejects the loser and
 * we retry with the next sequence.
 */
export async function createRequest(
  db: Client,
  input: CreateRequestInput,
): Promise<CreatedRequest> {
  const year = eatParts(new Date()).year;
  const base = await countForYear(db, input.orgId, year);

  for (let attempt = 0; attempt < 5; attempt++) {
    const sequence = base + 1 + attempt;
    const requestNo = `SR-${year}-${String(sequence).padStart(4, '0')}`;
    const id = crypto.randomUUID().replace(/-/g, '');
    try {
      await db.batch(
        [
          {
            sql: `INSERT INTO service_requests
                    (id, org_id, request_no, station_id, asset_id, category_id, raised_by,
                     issue, nature_of_breakdown, is_repeat_call, priority, assigned_engineer_id, status)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`,
            args: [
              id,
              input.orgId,
              requestNo,
              input.stationId,
              input.assetId,
              input.categoryId,
              input.raisedBy,
              input.issue,
              input.natureOfBreakdown,
              input.isRepeatCall ? 1 : 0,
              input.priority,
              input.assignedEngineerId ?? null,
            ],
          },
          ...(input.upload
            ? [insertUpload(input.orgId, input.raisedBy, 'service_request', id, input.upload)]
            : []),
          {
            sql: `INSERT INTO audit_logs
                    (org_id, actor_user_id, action, entity_type, entity_id, after_json)
                  VALUES (?, ?, 'requests.create', 'service_request', ?, ?)`,
            args: [
              input.orgId,
              input.raisedBy,
              id,
              JSON.stringify({
                request_no: requestNo,
                status: 'OPEN',
                follow_up_to: input.followUpTo,
              }),
            ],
          },
        ],
        'write',
      );
      return { id, requestNo };
    } catch (err) {
      if (isUniqueViolation(err) && attempt < 4) continue;
      throw err;
    }
  }
  throw new Error('Could not allocate a unique request number');
}
