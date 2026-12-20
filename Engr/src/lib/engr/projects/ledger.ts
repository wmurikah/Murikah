import type { SqlExecutor } from '../notify.ts';
import { rows, type Project } from './read.ts';
type Cost = {
  id: string;
  task_id: string;
  reference: string;
  state: string;
  amount_minor: number;
  maker_id: string;
  name: string;
};
type VendorCost = {
  id: string;
  task_id: string;
  wo_no: string;
  total_minor: number;
  currency: string;
  status: string;
  bill_id: string | null;
  bill_no: string | null;
  bill_total: number;
  allocation: number;
  bill_status: string | null;
  paid: number;
  bill_currency: string | null;
  other_currency: number;
};
export async function ledger(db: SqlExecutor, p: Project) {
  const internal = await rows<Cost>(
    db,
    `SELECT c.*,u.full_name name FROM project_internal_costs c JOIN users u ON u.org_id=c.org_id AND u.id=c.maker_id WHERE c.org_id=? AND c.project_id=? ORDER BY c.rowid`,
    p.org_id,
    p.id,
  );
  // Join only to live bills. A bill may cover several projects. Its balance is
  // displayed for reconciliation, never added to project spend.
  const linked = await rows<VendorCost>(
    db,
    `SELECT wc.id,t.id task_id,w.wo_no,wc.total_minor,wc.currency,wc.status,b.id bill_id,b.bill_no,bc.amount_minor allocation,b.total_minor bill_total,b.status bill_status,b.currency bill_currency,
 COALESCE((SELECT SUM(pay.amount_minor) FROM payments pay WHERE pay.org_id=b.org_id AND pay.bill_id=b.id AND pay.status!='REVERSED'),0) paid,
 EXISTS(SELECT 1 FROM payments pay WHERE pay.org_id=b.org_id AND pay.bill_id=b.id AND pay.status!='REVERSED' AND pay.currency<>b.currency) other_currency
 FROM project_tasks t JOIN work_orders w ON w.org_id=t.org_id AND w.id=t.order_id
 JOIN work_costs wc ON wc.org_id=w.org_id AND wc.work_order_id=w.id AND wc.contractor_id=w.contractor_id
 LEFT JOIN (bill_costs bc JOIN bills b ON b.id=bc.bill_id AND b.org_id=bc.org_id AND b.status<>'REJECTED')
 ON bc.cost_id=wc.id AND bc.org_id=wc.org_id AND b.contractor_id=wc.contractor_id
 WHERE t.org_id=? AND t.project_id=? AND wc.status<>'REJECTED'`,
    p.org_id,
    p.id,
  );
  const byTask = new Map<string, VendorCost>();
  let issue = '';
  for (const c of linked) {
    if (
      c.currency !== p.currency ||
      (c.bill_id && c.bill_currency !== p.currency) ||
      c.other_currency
    )
      issue = 'Check currencies before reconciling costs.';
    if (c.bill_id && c.allocation !== c.total_minor)
      issue = 'Check the amount billed against the approved cost.';
    if (byTask.has(c.task_id))
      issue = 'Resolve duplicate costs or bill links before reconciliation.';
    byTask.set(c.task_id, c);
  }
  const vendor = [...byTask.values()];
  let approved = 0,
    pending = 0;
  for (const c of internal) {
    if (c.state === 'Approved') approved += c.amount_minor;
    else if (c.state === 'Pending') pending += c.amount_minor;
  }
  for (const c of vendor) {
    if (c.status === 'APPROVED') approved += c.total_minor;
    else pending += c.total_minor;
  }
  if (!Number.isSafeInteger(approved + pending))
    issue = 'Review the total cost before reconciliation.';
  const missing = await rows<{ title: string }>(
    db,
    `SELECT t.title FROM project_tasks t WHERE t.org_id=? AND t.project_id=? AND t.state='Complete' AND t.contractor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM work_costs c WHERE c.org_id=t.org_id AND c.work_order_id=t.order_id AND c.contractor_id=t.contractor_id AND c.status<>'REJECTED')`,
    p.org_id,
    p.id,
  );
  const settled =
    !missing.length &&
    !issue &&
    !internal.some((c) => c.state === 'Pending') &&
    vendor.every(
      (c) => c.status === 'APPROVED' && c.bill_status === 'PAID' && c.paid === c.bill_total,
    );
  return { internal, vendor, approved, pending, settled, issue, missing };
}

// Field staff may correct their own entries without access to the full ledger.
export function pendingCosts(db: SqlExecutor, p: Project, user: string) {
  return rows<Pick<Cost, 'id' | 'reference' | 'task_id' | 'amount_minor'>>(
    db,
    "SELECT id,reference,task_id,amount_minor FROM project_internal_costs WHERE org_id=? AND project_id=? AND maker_id=? AND state='Pending'",
    p.org_id,
    p.id,
    user,
  );
}
