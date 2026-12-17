import { historyTime } from '../workHistory.ts';
const statuses: Record<string, string> = {
  PENDING_L1: 'Awaiting engineering manager approval',
  PENDING_L2: 'Awaiting second engineering approval',
  PENDING_L1_ENG: 'Awaiting engineering manager approval',
  PENDING_L2_ENG_MGR: 'Awaiting second engineering approval',
  PENDING_L3_FC: 'Awaiting finance approval',
  APPROVED_READY_FOR_PAYMENT: 'Ready for payment',
  SENT_TO_PROCUREMENT: 'Awaiting procurement approval',
  NOTIFIED_1M: 'One-month reminder sent',
  NOTIFIED_2W: 'Two-week reminder sent',
  TECH_ASSIGNED: 'Awaiting technician acceptance',
  TECH_ACCEPTED: 'Technician accepted',
  TECH_ONSITE: 'Technician on site',
  TECH_REJECTED: 'Technician declined',
  WORK_DONE_PENDING_CONFIRM: 'Awaiting location review',
  CONTRACTOR_NOTIFIED: 'Awaiting contractor response',
  CONTRACTOR_REJECTED: 'Contractor declined',
  IN_APP: 'In app',
  PREDEFINED_RATE: 'Predefined rate',
  RFQ: 'RFQ',
  LPO: 'LPO',
  PM: 'Preventive maintenance',
};
export function label(code: string) {
  return Object.hasOwn(statuses, code)
    ? statuses[code]
    : code === code.toUpperCase()
      ? code.charAt(0) + code.slice(1).toLowerCase().replaceAll('_', ' ')
      : code;
}
export function rfqStage(
  r: { status: string; submittedAt: string | null; releasedAt: string | null },
  quoted: number,
) {
  if (r.status !== 'OPEN') return label(r.status);
  if (r.releasedAt) return quoted ? 'Ready for evaluation' : 'Awaiting quotations';
  return r.submittedAt ? 'Awaiting release' : 'Draft';
}
export function dueTime(value: string | null) {
  if (!value) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T23:59:59+03:00' : value;
  return historyTime(date)?.iso ?? null;
}
export function slaText(due: string | null, now = Date.now()) {
  if (!due) return 'No target set';
  const minutes = Math.ceil(Math.abs(Date.parse(due) - now) / 60000);
  const duration =
    minutes < 60
      ? minutes + ' min'
      : minutes < 1440
        ? Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' min'
        : Math.floor(minutes / 1440) + ' d ' + Math.floor((minutes % 1440) / 60) + ' h';
  return Date.parse(due) < now ? 'Overdue by ' + duration : duration + ' remaining';
}
// Only these fixed validation messages can cross an HTML redirect. Never put
// raw form contents, database exceptions or arbitrary query text on the page.
const causes: Record<string, string> = {
  serial: 'The physical serial number does not match the asset register.',
  condition: 'Record the physical condition (maximum 500 characters).',
  note: 'Notes cannot exceed 500 characters.',
  reason: 'Record a rejection reason.',
  destination: 'Select an active destination in the same affiliate.',
  moved: 'Asset location changed during the transfer.',
  inactive: 'The receiving location is no longer active.',
  transferring: 'This asset already has an active transfer.',
  repair: 'Complete or cancel open repair work before requesting a transfer.',
  movement: 'Open repair work must be resolved before movement.',
  receipt: 'Open repair work appeared before receipt.',
  location: 'Location, asset and category must belong to the same location and affiliate.',
  schedule: 'The schedule maker cannot activate their own schedule.',
  activation: 'Review and reactivate the maintenance schedule before allocating.',
  missing_location: 'The schedule has no location to allocate to.',
  missing_contractor: 'The schedule has no assigned contractor.',
  mismatch: 'Asset location differs from the maintenance location.',
  coverage: 'The contractor does not cover this location or category.',
  replacement: 'Choose a different contractor for the replacement.',
  portal: 'Check contractor eligibility and portal access before assignment.',
  sourcing: 'Review the current work order or RFQ before preparing another assignment.',
  maker: 'The work order maker cannot assign it.',
  qualification: 'The contractor is not pre-qualified and active.',
  release: 'The RFQ maker cannot release their own submission.',
  lpo: 'The LPO maker cannot approve their own submission.',
  active_work: 'This LPO has active work and cannot be cancelled.',
  close: 'The LPO can only be closed once every work order is closed or cancelled.',
  items: 'Add at least one line item before submitting.',
  billed: 'That cost is already on another bill.',
  duplicate: 'That cost is already on this bill.',
  invoiced: 'Invoice recorded. Create a new bill for further costs.',
  costs: 'Attach at least one approved cost before submitting.',
  invoice: 'Add the contractor invoice before submitting.',
  submitter: 'The submitter cannot approve their own submission.',
  independent: 'A different approver is required at this level.',
  decided: 'A decision was already recorded at this level.',
};
export function causeCode(result: { code: string; message: string }) {
  return Object.keys(causes).find((key) => causes[key] === result.message) ?? result.code;
}
const messages: Record<string, string> = {
  forbidden: 'This step requires a different authorised user. Check the responsible party below.',
  not_found:
    'This record is unavailable in the current organisation. Return to the register to locate it.',
  routing:
    'Check whether an engineer has already been assigned and select an active engineer for an unassigned request.',
  recent: 'A reminder was sent within the last hour. Wait one hour between reminders.',
  responded:
    'Only outstanding invitations on a released RFQ can be reminded. Check the invitation and quote list.',
  blocked: 'Check that the contractor is active and has a working portal account.',
  validation: 'Check the required fields and enter valid amounts and dates.',
};
export function failure(code: string | null, correction: string) {
  if (code && Object.hasOwn(causes, code)) return causes[code] + ' ' + correction;
  return (
    (code && Object.hasOwn(messages, code) ? messages[code] : null) ??
    (code === 'conflict' ? 'The record or its prerequisites changed. ' : '') + correction
  );
}
