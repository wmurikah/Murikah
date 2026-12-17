// Only fixed SQL aliases from the queue, detail and write guards are allowed.
export function scheduleProblem(alias: 's' | 'ps' | 'p' = 's') {
  return `CASE
 WHEN NOT EXISTS (SELECT 1 FROM stations st WHERE st.id=${alias}.station_id AND st.org_id=${alias}.org_id
   AND st.deleted_at IS NULL AND st.status='ACTIVE') THEN 'Choose an active maintenance location.'
 WHEN ${alias}.asset_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id=${alias}.asset_id AND a.org_id=${alias}.org_id
   AND a.deleted_at IS NULL AND a.station_id=${alias}.station_id) THEN 'Update the schedule to the asset’s current location.'
 WHEN NOT EXISTS (SELECT 1 FROM contractors c WHERE c.id=${alias}.assigned_contractor_id AND c.org_id=${alias}.org_id
   AND c.deleted_at IS NULL AND c.status='ACTIVE') THEN 'Choose an active contractor for the schedule.'
 END`;
}

export const allocatableSchedule = `s.status='ACTIVE' AND (${scheduleProblem()}) IS NULL`;
