// All SQL fragments use rq as the scoped RFQ alias.
export const alwaysApproveRoles = ['OWNER', 'ADMIN'];
export const senderSql = `(SELECT a.actor_user_id FROM audit_logs a
  WHERE a.org_id = rq.org_id AND a.entity_type = 'rfq' AND a.entity_id = rq.id
    AND a.action = 'rfq.award' ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1)`;

// Bind the decision to the award presented for review, including a resubmission
// of the same quote. The UPDATE checks this again under the write lock.
export const reviewVersion = `json_array(rq.id, rq.updated_at, rq.rfq_no, rq.request_id,
  rq.created_by, rq.approval_threshold_minor, rq.currency,
  (SELECT a.id FROM audit_logs a WHERE a.org_id = rq.org_id AND a.entity_type = 'rfq'
    AND a.entity_id = rq.id AND a.action = 'rfq.award'
    ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1),
  (SELECT json_array(q.id, q.updated_at, q.contractor_id, c.name, q.total_minor, q.currency)
    FROM quotes q LEFT JOIN contractors c ON c.id = q.contractor_id AND c.org_id = q.org_id
    WHERE q.org_id = rq.org_id AND q.rfq_id = rq.id AND q.status = 'SELECTED'))`;

export function eligibleApprover(
  actor: { roles: readonly string[]; perms: readonly string[]; userId: string },
  creator: string,
  sender: string | null,
) {
  return (
    actor.perms.includes('rfq.award') &&
    (actor.roles.some((role) => alwaysApproveRoles.includes(role)) ||
      (actor.userId !== creator && actor.userId !== sender))
  );
}
