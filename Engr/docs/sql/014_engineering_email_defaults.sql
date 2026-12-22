-- Engr notification settings. Safe to rerun in Turso / Drizzle.
-- Only the original 22 December start is rescheduled. Other edits are preserved.
-- No tables change. The final result should show one Hass root and EMAIL enabled in channels.
WITH target AS (SELECT id FROM organisations WHERE parent_org_id IS NULL
 AND lower(trim(name)) IN ('hass','hass group') AND status='ACTIVE' AND deleted_at IS NULL)
 INSERT INTO org_settings(org_id,key,value_json)
 SELECT id,'engineering_email_v1','{"enabled":true,"firstRunEat":"2026-12-23T10:00","daily":true,"dailyTime":"08:00","weekly":true,"weeklyDay":1,"weeklyTime":"08:00","reminders":true,"beforeHours":2,"repeatHours":24,"noTargetHours":24,"escalateHours":24,"criticalHours":0,"contractors":true,"contractorHours":24,"projects":true,"suppressClosed":true,"ccAssignedEngineer":true,"ccUserIds":[]}' FROM target WHERE (SELECT count(*) FROM target)=1
 ON CONFLICT(org_id,key) DO UPDATE SET
 value_json=json_set(org_settings.value_json,'$.firstRunEat',json_extract(excluded.value_json,'$.firstRunEat')),
 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE json_valid(org_settings.value_json)
 AND json_extract(org_settings.value_json,'$.firstRunEat')='2026-12-22T17:00';

SELECT o.name, json_extract(s.value_json,'$.firstRunEat') AS first_run_eat,
 s.value_json AS email_rules, c.value_json AS channels, q.value_json AS quiet_hours
FROM organisations o JOIN org_settings s ON s.org_id=o.id AND s.key='engineering_email_v1'
LEFT JOIN org_settings c ON c.org_id=o.id AND c.key='notification_channels'
LEFT JOIN org_settings q ON q.org_id=o.id AND q.key='quiet_hours'
WHERE o.parent_org_id IS NULL AND lower(trim(o.name)) IN ('hass','hass group')
AND o.status='ACTIVE' AND o.deleted_at IS NULL;
