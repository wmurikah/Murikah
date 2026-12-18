import type { WorkOrderDetail } from './repos/workOrders.ts';
import { EAT_OFFSET_MINUTES } from './time.ts';

export type History = Pick<
  WorkOrderDetail,
  | 'status'
  | 'createdAt'
  | 'contractorAcceptedAt'
  | 'techAssignedAt'
  | 'techAcceptedAt'
  | 'onsiteAt'
  | 'closedAt'
  | 'cancelledAt'
  | 'declinedAt'
>;

export function workHistory(wo: History) {
  const stages = [
    { label: 'Created', at: wo.createdAt },
    { label: 'Contractor accepted', at: wo.contractorAcceptedAt },
    { label: 'Technician assigned', at: wo.techAssignedAt },
    { label: 'Technician accepted', at: wo.techAcceptedAt },
    { label: 'On site', at: wo.onsiteAt },
  ];
  if (wo.status === 'CONTRACTOR_REJECTED') {
    return [{ label: 'Created', at: wo.createdAt }, { label: 'Contractor declined', at: wo.declinedAt }];
  }
  if (wo.status === 'CANCELLED') {
    return [
      ...stages.filter(
        ({ at }) => at && (!wo.cancelledAt || Date.parse(at) <= Date.parse(wo.cancelledAt)),
      ),
      { label: 'Cancelled', at: wo.cancelledAt },
    ];
  }
  return [...stages, { label: 'Closed', at: wo.closedAt }];
}

export function historyTime(at: string) {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  const local = new Date(ms + EAT_OFFSET_MINUTES * 60_000).toISOString();
  return {
    iso,
    local: local.slice(0, 16).replace('T', ' ') + ' EAT',
    precise: local.slice(0, 19).replace('T', ' ') + ' EAT',
    localIso: local.slice(0, -1) + '+03:00',
  };
}
