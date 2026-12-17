# Engr workflow handoffs

Use **Needs my action → Operational bottlenecks** to find a record by module, responsible party, age or SLA status. **Needs my action** shows the signed-in user’s eligible work. Management visibility alone does not grant approval rights.

## Reading an action

Open **My tasks** for your personal queue. Each current step shows status, responsible party, next action, deadline, SLA status, escalation owner and an available action. When you cannot perform the next step, the record identifies who to follow up with. A missing deadline appears as **No deadline set**. A review link opens the record or form without submitting it.

Managers with access can switch to **Operational bottlenecks** and filter by overdue steps or by missing targets. Returning from a record restores the chosen view. On a phone, choose **Full table** to switch from labelled rows. Dashboard totals and charts remain separate.

## Recovering work

- Cancelling the last live order for an assigned request returns the request to Accepted. Review the original request to prepare a new draft. Independent approval still applies.
- Cancelling or declining a maintenance order returns its visit to the schedule. Open **Review maintenance visit** to see earlier orders. After a refusal, pause the schedule, change the contractor and have an eligible manager reactivate it. A missed visit still on the current schedule can be allocated with its original due date.
- These transitions apply when the order changes. Previously stranded records need separate review. No historical data is rewritten.

## Where to verify each change

| Item | Screen | Expected result |
| --- | --- | --- |
| 19 | Work orders → declined request order → Reassign contractor | The request retains the previous order and rejection. A different eligible contractor can be proposed. Another manager must release the draft. |
| 20 | Maintenance → paused schedule | The creator sees the independent activation requirement. Eligible managers can open the schedule from Needs my action. |
| 21 | Maintenance → calendar → occurrence | Allocation requires an active schedule, active location and contractor, and an asset still at that location. Follow the schedule link to correct setup. |
| 22 | Needs my action → Payments | The ready count, action queue and payment form follow the same payer policy. An authorised final approver can record payment while the current policy allows it. |
| 23 | Costs or Bills → approvals | A submitter or previous approver cannot decide the next level. The detail explains when another reviewer must act. |
| 24 | Requests → unassigned request | See the engineering queue and escalation contacts. An authorised manager can assign an active engineer for this request or edit future routing. |
| 25 | RFQs → register and detail | Check Draft, Awaiting release, Awaiting quotations and Ready for evaluation as the RFQ progresses. |
| 26 | LPOs → order | Follow submission, independent approval, issue, linked work and closure. |
| 27 | Contractor → Costs → draft | Add a cost item and save a positive subtotal to unlock submission. |
| 28 | Contractor → Bills → draft | Follow the checklist for approved costs, required invoice and submission. |
| 29 | Assets → transfers | Review both location managers, independent approval, dispatch and receipt. |
| 30 | RFQs → released RFQ → Invitations | Check outstanding responses and time remaining. Release managers can remind an outstanding invitee once per hour. |
| 31 | Registers, details and report preview | Read business labels for stored workflow codes. Raw data and API values remain available for integrations. |
| 32 | Failed actions | Check specific instructions for stale decisions, serial mismatches, incomplete submissions and assignment conflicts. |
| 33 | History, approvals, audit and deadlines | Review EAT dates and times. UTC remains available for audit. Date-only deadlines use the end of the local day. |
| 34 | Received transfer → Review paused maintenance | Maintenance editors receive a review notification. Correct the location, contractor and date before independent activation. |
| 35 | Administration → SLAs → Automatic reminders and escalations | Set monitoring targets and the escalation delay. Review existing overdue work before enabling alerts. |
| 36 | Needs my action → Operational bottlenecks | Filter overdue records or missing targets and follow the record link to the relevant queue or detail. |

## Activating automatic alerts

No new migration is required on an Engr database current through migration 012. The worker uses the existing five-minute trigger, organisation settings, audit log and notification queue.

1. With SLA management rights, enter whole hours for the modules you want to monitor. Leave other modules blank. Save with automatic reminders unchecked to review the operational queue first.
2. Review **Overdue** and **No target**. Existing work order SLA targets, maintenance visits, quotation deadlines and invoice due dates take precedence for their stages. Fallback targets use the latest recorded step update. Age is measured from that update.
3. Set the delay after the deadline, enable reminders and save with fresh MFA. The setting applies to existing records too. Verify delivery in the personal inbox and notification audit.
4. To stop future scans for the organisation, clear the checkbox and save. Already queued messages remain in the delivery queue.

The worker queues up to 20 overdue steps per active organisation per scan. A stage gets one reminder and one escalation. A step already past the escalation delay goes straight to escalation. Engineering assignment managers or finance approvers with record access handle escalations. If there is no eligible direct recipient, the worker tries management. Delivery uses the organisation’s configured channels. Escalation never changes ownership, closes a record or bypasses approval checks.

The management view counts active steps. It requires organisation scope, report access and an engineering manager, financial controller, administrator or owner role. Each module also requires its own permission. Personal tasks stay separate and open by default. To avoid counting the same decision twice, a linked draft or RFQ takes precedence over the accepted request, an unissued LPO covers its draft orders, and a paused schedule covers its pending visits.
