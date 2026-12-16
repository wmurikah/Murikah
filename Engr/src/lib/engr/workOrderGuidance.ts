import type { WorkOrderListRow } from './repos/workOrders.ts';
import { historyTime } from './workHistory.ts';

type Order = Pick<
  WorkOrderListRow,
  'status' | 'source' | 'arrivalPending' | 'technicianName' | 'contractorName' | 'assignmentDueAt'
>;

export function assignmentDeadline(wo: Order, now = Date.now()) {
  if (wo.status !== 'CONTRACTOR_ACCEPTED' || !wo.assignmentDueAt) return null;
  const time = historyTime(wo.assignmentDueAt);
  if (!time) return null;
  const overdue = now > Date.parse(time.iso);
  return { overdue, text: (overdue ? 'Assignment overdue since ' : 'Assign by ') + time.local };
}

export function workStatus(status: string) {
  switch (status) {
    case 'TECH_ASSIGNED':
      return 'Awaiting technician acceptance';
    case 'TECH_ACCEPTED':
      return 'Technician accepted';
    case 'TECH_ONSITE':
      return 'Technician on site';
    case 'WORK_DONE_PENDING_CONFIRM':
      return 'Awaiting location review';
    default:
      return status.charAt(0) + status.slice(1).toLowerCase().replaceAll('_', ' ');
  }
}

export function technicianLabel(wo: Order) {
  if (wo.technicianName) return wo.technicianName;
  switch (wo.status) {
    case 'CREATED':
      return wo.source === 'LPO' ? 'Awaiting LPO issue' : 'Awaiting manager approval';
    case 'CONTRACTOR_NOTIFIED':
      return 'Awaiting contractor acceptance';
    case 'CONTRACTOR_REJECTED':
      return 'Contractor declined';
    case 'CONTRACTOR_ACCEPTED':
      return 'Awaiting contractor assignment';
    case 'TECH_REJECTED':
      return 'Technician declined';
    case 'CANCELLED':
      return 'Not applicable';
    default:
      return 'Technician not recorded';
  }
}

export function nextStep(wo: Order): [string, string] {
  const contractor = wo.contractorName ?? 'Contractor';
  const tech = wo.technicianName ?? 'Technician';
  switch (wo.status) {
    case 'CREATED':
      return wo.source === 'LPO'
        ? ['Procurement', 'Complete approval and issue the LPO to notify the contractor.']
        : ['Engineering manager', 'Review the proposed contractor before releasing this order.'];
    case 'CONTRACTOR_NOTIFIED':
      return [contractor, 'Accept or decline this work order.'];
    case 'CONTRACTOR_ACCEPTED':
      return [contractor, 'Assign a technician from the contractor inbox.'];
    case 'CONTRACTOR_REJECTED':
      return [
        'Engineering team',
        'The contractor declined. Review the order and arrange an alternative.',
      ];
    case 'TECH_ASSIGNED':
      return [tech, 'Accept or decline the assignment in the technician inbox.'];
    case 'TECH_REJECTED':
      return [contractor, 'The technician declined. Contact engineering to review the assignment.'];
    case 'TECH_ACCEPTED':
      return wo.arrivalPending
        ? ['Location manager', 'Confirm the technician is on site.']
        : [tech, 'Submit the safety analysis and request arrival confirmation.'];
    case 'TECH_ONSITE':
      return [tech, 'Start the work and record the repair.'];
    case 'IN_PROGRESS':
      return [tech, 'Complete the work and submit the job card for review.'];
    case 'WORK_DONE_PENDING_CONFIRM':
      return ['Location manager', 'Review the completed work and close or reopen the order.'];
    case 'CLOSED':
      return ['Closed', 'No further work is pending on this order.'];
    case 'CANCELLED':
      return ['Cancelled', 'No further action is required.'];
    default:
      return ['Engineering team', 'Review the current work order status.'];
  }
}
