import { actorDataScope } from '../auth/dataScope.ts';

// Shared by work order reads and pending counts. EXISTS keeps one row per order.
export const pendingArrival = `wo.status = 'TECH_ACCEPTED' AND EXISTS (
  SELECT 1 FROM site_arrivals sa
  WHERE sa.org_id = wo.org_id AND sa.work_order_id = wo.id
    AND sa.confirmation_status = 'PENDING'
)`;

export const requestDraft = `wo.status = 'CREATED' AND wo.source = 'REQUEST' AND EXISTS (
  SELECT 1 FROM service_requests sr
  WHERE sr.org_id = wo.org_id AND sr.id = wo.request_id
    AND sr.deleted_at IS NULL AND sr.status = 'ACCEPTED'
)`;

export const contractorReady = `(SELECT COUNT(DISTINCT p.key) FROM contractors vendor
  JOIN users u ON u.id = vendor.portal_user_id AND u.org_id = vendor.org_id
  JOIN user_roles ur ON ur.user_id = u.id
  JOIN roles role ON role.id = ur.role_id AND (role.org_id IS NULL OR role.org_id = u.org_id)
  JOIN role_permissions rp ON rp.role_id = role.id
  JOIN permissions p ON p.id = rp.permission_id
  WHERE vendor.id = wo.contractor_id AND vendor.org_id = wo.org_id
    AND vendor.status = 'ACTIVE' AND vendor.is_prequalified = 1 AND vendor.deleted_at IS NULL
    AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
    AND p.key IN ('workorder.view', 'workorder.accept')) = 2`;

interface Actor {
  userId: string;
  roles: readonly string[];
  perms: readonly string[];
}

export function mayReviewAssignment(actor: Actor) {
  return (
    actorDataScope(actor.roles) === 'org' &&
    actor.perms.includes('requests.view') &&
    actor.perms.includes('workorder.assign')
  );
}

export interface DraftInfo {
  requestId: string;
  createdBy: string;
  ready: boolean;
}

export function assignmentReview(actor: Actor, draft?: DraftInfo) {
  if (!draft || actorDataScope(actor.roles) !== 'org') return null;
  const creator = draft.createdBy === actor.userId;
  const reviewer = !creator && mayReviewAssignment(actor);
  return {
    creator,
    blocked: (creator || reviewer) && !draft.ready,
    href: reviewer ? `/requests/${encodeURIComponent(draft.requestId)}#review-assignment` : null,
  };
}

/** The same role-specific action set drives the sidebar and the portal queue. */
export function portalActions(scope: 'contractor' | 'technician', perms: readonly string[]) {
  const conditions: string[] = [];
  if (scope === 'contractor') {
    if (perms.includes('workorder.accept')) conditions.push("wo.status = 'CONTRACTOR_NOTIFIED'");
    if (perms.includes('workorder.assign_technician'))
      conditions.push("wo.status = 'CONTRACTOR_ACCEPTED'");
  } else {
    if (perms.includes('workorder.execute'))
      conditions.push("wo.status IN ('TECH_ASSIGNED', 'TECH_ONSITE')");
    if (perms.includes('jobcard.submit'))
      conditions.push("wo.status IN ('TECH_ONSITE', 'IN_PROGRESS')");
    if (perms.includes('jsa.submit'))
      conditions.push(`wo.status = 'TECH_ACCEPTED' AND NOT (${pendingArrival}) AND NOT EXISTS (
      SELECT 1 FROM job_safety_analyses j WHERE j.org_id = wo.org_id AND j.work_order_id = wo.id
      AND j.arrival_requested_at IS NOT NULL)`);
  }
  return { sql: conditions.join(' OR ') || '0' };
}
