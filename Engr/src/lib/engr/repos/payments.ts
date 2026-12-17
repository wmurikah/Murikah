/**
 * Payments against a ready bill. Recording and reversing write the payment row's
 * status; the bill's own status is only ever changed through billState
 * (markPaidIfCovered and reopenIfUncovered). Partial settlement is supported: a
 * bill becomes PAID only once non-reversed payments cover the total, and a
 * reversal reopens it if the paid total drops below the total. Org-scoped.
 */
import type { Client } from '@libsql/client/web';
import { enqueue, type SqlExecutor } from '../notify';
import { markPaidIfCovered, reopenIfUncovered } from '../workflow/billState';
import { checkPayer,payableBill,payerSql } from '../workflow/sod';

const newId = (): string => crypto.randomUUID().replace(/-/g, '');

export type PaymentResult =
  | { ok: true; paymentId?: string }
  | { ok: false; code: 'not_found' | 'forbidden' | 'invalid' | 'conflict'; message: string };

async function l3Approver(db: Client, orgId: string, billId: string): Promise<string | null> {
  const res = await db.execute({
    sql: `SELECT approver_id FROM bill_approvals
           WHERE org_id = ? AND bill_id = ? AND level = 3 AND decision = 'APPROVED' AND approver_id IS NOT NULL LIMIT 1`,
    args: [orgId, billId],
  });
  const row = res.rows[0];
  return row ? String(row.approver_id) : null;
}

export async function recordPayment(
  db: Client,
  ctx: { orgId: string; userId: string },
  input: {
    billId: string;
    amountMinor: number;
    method: string | null;
    reference: string | null;
    paidAt: string | null;
  },
): Promise<PaymentResult> {
  const { orgId } = ctx;
  const billRes = await db.execute({
    sql: `SELECT contractor_id, status, total_minor FROM bills WHERE id = ? AND org_id = ? LIMIT 1`,
    args: [input.billId, orgId],
  });
  const bill = billRes.rows[0];
  if (!bill) return { ok: false, code: 'not_found', message: 'Bill not found.' };
  if (String(bill.status) !== 'APPROVED_READY_FOR_PAYMENT') {
    return { ok: false, code: 'conflict', message: 'This bill is not ready for payment.' };
  }

  // Segregation of duties: the approver-versus-payer switch.
  const payerCheck = checkPayer({
    actorId: ctx.userId,
    l3ApproverId: await l3Approver(db, orgId, input.billId),
  });
  if (!payerCheck.ok)
    return { ok: false, code: 'forbidden', message: payerCheck.reason ?? 'Segregation of duties.' };

  const paidRes = await db.execute({
    sql: `SELECT COALESCE(SUM(amount_minor), 0) AS paid FROM payments
           WHERE org_id = ? AND bill_id = ? AND status != 'REVERSED'`,
    args: [orgId, input.billId],
  });
  const remaining = Number(bill.total_minor) - Number(paidRes.rows[0]?.paid ?? 0);
  if (!(input.amountMinor > 0)) {
    return { ok: false, code: 'invalid', message: 'Enter a positive amount.' };
  }
  if (input.amountMinor > remaining) {
    return { ok: false, code: 'invalid', message: 'The amount exceeds the outstanding balance.' };
  }

  const id = newId();
  const now = new Date().toISOString();
  const tx = await db.transaction('write');
  try {
    const ready = await tx.execute({sql:`SELECT 1 FROM bills b WHERE b.org_id=? AND b.id=? AND ${payableBill} AND ${payerSql}
      AND b.total_minor >= ? + (SELECT COALESCE(SUM(amount_minor),0) FROM payments
        WHERE org_id=b.org_id AND bill_id=b.id AND status<>'REVERSED')`,args:[orgId,input.billId,ctx.userId,input.amountMinor]});
    if (!ready.rows.length) {
      await tx.rollback();
      return {ok:false,code:'conflict',message:'Check the latest outstanding balance and payment eligibility.'};
    }
    await tx.execute({
      sql: `INSERT INTO payments (id, org_id, bill_id, amount_minor, method, reference, paid_at, recorded_by, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RECORDED')`,
      args: [
        id,
        orgId,
        input.billId,
        input.amountMinor,
        input.method,
        input.reference,
        input.paidAt ?? now,
        ctx.userId,
      ],
    });
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'payment.record', 'payment', ?, ?)`,
      args: [
        orgId,
        ctx.userId,
        id,
        JSON.stringify({ bill_id: input.billId, amount_minor: input.amountMinor }),
      ],
    });
    await enqueue(tx, orgId, {
      recipientType: 'contractor',
      recipientId: String(bill.contractor_id),
      templateKey: 'payment.recorded',
      subject: 'A payment was recorded on your bill',
      body: 'A payment has been recorded against your bill.',
      entityType: 'bill',
      entityId: input.billId,
    });
    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }
  // The bill's status is owned by billState.
  await markPaidIfCovered(db, ctx, input.billId);
  return { ok: true, paymentId: id };
}

/** The same projection drives the review page and the check under the write lock. */
export async function getReversalReview(db: SqlExecutor, orgId: string, paymentId: string) {
  const result = await db.execute({
    sql: `SELECT p.id, p.status, p.amount_minor, p.currency, p.reference, p.method, p.paid_at,
                 b.id AS bill_id, b.bill_no, b.total_minor, b.status AS bill_status,
                 c.id AS contractor_id, c.name AS contractor_name,
                 (SELECT COALESCE(SUM(other.amount_minor), 0) FROM payments other
                   WHERE other.org_id = p.org_id AND other.bill_id = p.bill_id
                     AND other.status != 'REVERSED') AS paid
            FROM payments p
            JOIN bills b ON b.id = p.bill_id AND b.org_id = p.org_id
            JOIN contractors c ON c.id = b.contractor_id AND c.org_id = b.org_id
           WHERE p.org_id = ? AND p.id = ?`,
    args: [orgId, paymentId],
  });
  const row = result.rows[0];
  if (!row) return null;
  const amountMinor = Number(row.amount_minor);
  const balance = Number(row.total_minor) - Number(row.paid);
  const review = {
    paymentId,
    status: String(row.status),
    billId: String(row.bill_id),
    billNo: String(row.bill_no),
    billStatus: String(row.bill_status),
    contractorName: String(row.contractor_name),
    reference: row.reference == null ? null : String(row.reference),
    method: row.method == null ? null : String(row.method),
    paidAt: row.paid_at == null ? null : String(row.paid_at),
    currency: String(row.currency),
    amountMinor,
    outstandingMinor: Math.max(0, balance),
    resultingMinor: Math.max(0, balance + amountMinor),
    reopens: row.bill_status === 'PAID' && balance + amountMinor > 0,
  };
  // Optimistic concurrency check only. No amounts from the client drive accounting.
  const snapshot = JSON.stringify([orgId, row.contractor_id, Number(row.total_minor), review]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
  const reviewKey = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join(
    '',
  );
  return { ...review, reviewKey };
}

export async function reversePayment(
  db: Client,
  ctx: { orgId: string; userId: string },
  paymentId: string,
  input: { confirm?: unknown; reason?: unknown; reviewKey?: unknown },
): Promise<PaymentResult> {
  const { orgId } = ctx;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (input.confirm !== paymentId || !reason || reason.length > 500 || !input.reviewKey) {
    return {
      ok: false,
      code: 'invalid',
      message:
        'Review the payment, enter a reason of up to 500 characters and confirm the reversal.',
    };
  }
  const tx = await db.transaction('write');
  try {
    const review = await getReversalReview(tx, orgId, paymentId);
    if (!review) {
      await tx.rollback();
      return { ok: false, code: 'not_found', message: 'Payment not found.' };
    }
    if (review.status === 'REVERSED' || review.reviewKey !== input.reviewKey) {
      await tx.rollback();
      return {
        ok: false,
        code: 'conflict',
        message: 'The payment or bill changed. Review the latest details.',
      };
    }
    const moved = await tx.execute({
      sql: `UPDATE payments SET status = 'REVERSED' WHERE id = ? AND org_id = ? AND status = ?`,
      args: [paymentId, orgId, review.status],
    });
    if (moved.rowsAffected !== 1) {
      await tx.rollback();
      return { ok: false, code: 'conflict', message: 'This payment can no longer be reversed.' };
    }
    await tx.execute({
      sql: `INSERT INTO audit_logs (org_id, actor_user_id, action, entity_type, entity_id, after_json)
            VALUES (?, ?, 'payment.reverse', 'payment', ?, ?)`,
      args: [
        orgId,
        ctx.userId,
        paymentId,
        JSON.stringify({
          bill_id: review.billId,
          amount_minor: review.amountMinor,
          currency: review.currency,
          outstanding_before_minor: review.outstandingMinor,
          outstanding_after_minor: review.resultingMinor,
          reason,
        }),
      ],
    });
    await reopenIfUncovered(tx, ctx, review.billId);
    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }
  return { ok: true, paymentId };
}

// ---- reads ------------------------------------------------------------------

export interface PaymentRow {
  id: string;
  amountMinor: number;
  currency: string;
  method: string | null;
  reference: string | null;
  paidAt: string | null;
  status: string;
}

export async function listPaymentsForBill(
  db: Client,
  orgId: string,
  billId: string,
): Promise<PaymentRow[]> {
  const res = await db.execute({
    sql: `SELECT id, amount_minor, currency, method, reference, paid_at, status
            FROM payments WHERE org_id = ? AND bill_id = ? ORDER BY created_at`,
    args: [orgId, billId],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    amountMinor: Number(row.amount_minor),
    currency: String(row.currency),
    method: row.method == null ? null : String(row.method),
    reference: row.reference == null ? null : String(row.reference),
    paidAt: row.paid_at == null ? null : String(row.paid_at),
    status: String(row.status),
  }));
}

export interface ReadyBillRow {
  id: string;
  billNo: string;
  contractorName: string;
  totalMinor: number;
  paidMinor: number;
  currency: string;
}

/** Bills ready for payment, with how much has been paid so far. */
export async function listReadyBills(db: Client, orgId: string,actorId?:string): Promise<ReadyBillRow[]> {
  const res = await db.execute({
    sql: `SELECT b.id, b.bill_no, b.total_minor, b.currency, c.name AS contractor_name,
                 (SELECT COALESCE(SUM(p.amount_minor), 0) FROM payments p
                   WHERE p.bill_id = b.id AND p.org_id = b.org_id AND p.status != 'REVERSED') AS paid
            FROM bills b
            JOIN contractors c ON c.id = b.contractor_id
           WHERE b.org_id = ? AND ${payableBill} ${actorId?' AND '+payerSql:''}
        ORDER BY b.created_at`,
    args: actorId?[orgId,actorId]:[orgId],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    billNo: String(row.bill_no),
    contractorName: String(row.contractor_name),
    totalMinor: Number(row.total_minor),
    paidMinor: Number(row.paid ?? 0),
    currency: String(row.currency),
  }));
}

export interface RecentPaymentRow {
  id: string;
  billId: string;
  billNo: string;
  amountMinor: number;
  currency: string;
  method: string | null;
  status: string;
  paidAt: string | null;
}

/** Recent payments across the org, so the financial controller can reverse one. */
export async function listRecentPayments(
  db: Client,
  orgId: string,
  limit = 50,
): Promise<RecentPaymentRow[]> {
  const res = await db.execute({
    sql: `SELECT p.id, p.bill_id, p.amount_minor, p.currency, p.method, p.status, p.paid_at, b.bill_no
            FROM payments p
            JOIN bills b ON b.id = p.bill_id AND b.org_id = p.org_id
           WHERE p.org_id = ? ORDER BY p.created_at DESC LIMIT ?`,
    args: [orgId, limit],
  });
  return res.rows.map((row) => ({
    id: String(row.id),
    billId: String(row.bill_id),
    billNo: String(row.bill_no),
    amountMinor: Number(row.amount_minor),
    currency: String(row.currency),
    method: row.method == null ? null : String(row.method),
    status: String(row.status),
    paidAt: row.paid_at == null ? null : String(row.paid_at),
  }));
}
