// Generate the two standalone Turso console scripts from the migration source.
import { writeFileSync } from 'node:fs';
import { projects, sql } from './migrations/013_projects.ts';
const objects = [...sql.matchAll(/CREATE (?:TABLE|INDEX) IF NOT EXISTS (\w+)/g)].map(
  (m) => "'" + m[1] + "'",
);
const prerequisites =
  'organisations roles users role_permissions permissions user_roles stations contractors technicians service_requests assets work_orders quotes work_costs bills bill_costs payments notifications audit_logs attachments supplier_invoices asset_movements'.split(
    ' ',
  );
const check = `WITH checks AS (
 SELECT
 (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN (${prerequisites.map((t) => "'" + t + "'").join(',')}))=${prerequisites.length}
 AND EXISTS(SELECT 1 FROM pragma_table_info('bills') WHERE name='invoice_required')
 AND EXISTS(SELECT 1 FROM pragma_table_info('attachments') WHERE name='file_content')
 AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name='ix_work_order_thread')
 AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name='ux_roles_system') AS prerequisites_ok,
 (SELECT count(*) FROM sqlite_schema WHERE name IN (${objects.join(',')})) AS project_objects,
 (SELECT count(*) FROM roles WHERE code='INTERNAL_TECHNICIAN') AS technician_roles,
 (SELECT checksum FROM schema_migrations WHERE id='013') AS recorded
), readiness AS (
 SELECT iif(prerequisites_ok=0, 'STOP - check schema through 012',
 iif(recorded IS NULL AND project_objects=0 AND technician_roles=0, 'READY',
 iif( recorded='${projects.checksum}' AND project_objects=${objects.length} AND technician_roles=1
 AND EXISTS(SELECT 1 FROM roles WHERE code='INTERNAL_TECHNICIAN' AND org_id IS NULL AND is_system=1)
, 'INSTALLED',
 'STOP - review schema, role or migration conflict'))) AS result, project_objects, technician_roles
 FROM checks
)`;
const preflight = `-- Engr 013. Read only. Check the result before using the installation script.
${check}
SELECT *, EXISTS(SELECT 1 FROM schema_migrations WHERE id='008') AS history_008,
 EXISTS(SELECT 1 FROM schema_migrations WHERE id='012') AS history_012 FROM readiness;
`;
const apply = `-- Engr 013. Back up first. Run only if preflight returns READY.
-- Drizzle Studio wraps the entire selection in one batch. Keep its default settings.
${check}
INSERT INTO schema_migrations(id,description,checksum)
SELECT '013',iif(result='READY','${projects.description}',NULL),'${projects.checksum}'
FROM readiness WHERE result<>'INSTALLED';
${sql}
${preflight}`;
writeFileSync(new URL('./turso-web/16_check_projects.sql', import.meta.url), preflight);
writeFileSync(new URL('./turso-web/17_apply_projects.sql', import.meta.url), apply);
