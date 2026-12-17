// Only fixed SQL aliases from the queue, detail and write guards are allowed.
export function scheduleProblem(alias: 's' | 'ps' | 'p' = 's') {
  return `CASE
 WHEN NOT EXISTS (SELECT 1 FROM stations st WHERE st.id=${alias}.station_id AND st.org_id=${alias}.org_id
   AND st.deleted_at IS NULL AND st.status='ACTIVE') THEN 'Choose an active maintenance location.'
 WHEN ${alias}.asset_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id=${alias}.asset_id AND a.org_id=${alias}.org_id
   AND a.deleted_at IS NULL AND a.station_id=${alias}.station_id) THEN 'Update the schedule to the asset’s current location.'
 WHEN NOT EXISTS (SELECT 1 FROM contractors c WHERE c.id=${alias}.assigned_contractor_id AND c.org_id=${alias}.org_id
   AND c.deleted_at IS NULL AND c.status='ACTIVE') THEN 'Choose an active contractor for the schedule.'
 WHEN EXISTS (
   SELECT 1 FROM pm_occurrences visit JOIN work_orders w
     ON w.pm_occurrence_id=visit.id AND w.org_id=visit.org_id
   WHERE visit.org_id=${alias}.org_id AND visit.pm_schedule_id=${alias}.id
     AND (visit.status IN ('SCHEDULED','NOTIFIED_1M','NOTIFIED_2W')
       OR (visit.status='MISSED' AND (${alias}.next_due_date IS NULL OR ${alias}.next_due_date=visit.due_date)))
     AND w.deleted_at IS NULL AND w.status='CONTRACTOR_REJECTED'
     AND w.contractor_id=${alias}.assigned_contractor_id
 ) THEN 'This contractor declined a pending visit. Select a different contractor and request independent activation.'
 END`;
}

// Schedule and occurrence must be joined as s and o, including in the guarded update.
export const visitProblem = `CASE
 WHEN s.status <> 'ACTIVE' THEN 'Review and activate the schedule before allocation.'
 ELSE ${scheduleProblem()} END`;

export const pendingVisit = `(o.status IN ('SCHEDULED','NOTIFIED_1M','NOTIFIED_2W')
 OR (o.status='MISSED' AND (s.next_due_date IS NULL OR s.next_due_date=o.due_date)))`;
export const allocatableSchedule = `${pendingVisit} AND (${visitProblem}) IS NULL`;
