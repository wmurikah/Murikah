# Engr Projects

Open **Operations → Projects** at `/projects`. Each project covers one location, one delivery model (Internal, Contractor or Mixed) and one budget in the organisation's base currency. The **Schedule** shows dependencies, task progress and target dates in the EAT calendar. Overall progress is the average of non-cancelled tasks. Tasks have equal weight.

## Rollout

Back up the Engr database and test on a copy before deploying the Worker. Run `node tools/restore-db-assets.mjs` from Engr to materialise the SQL files if installation scripts were skipped. Choose one migration path.

* **Turso Web** — Run `db/turso-web/16_check_projects.sql` first. For READY, run **all** of `db/turso-web/17_apply_projects.sql` in one transaction on a connection that stops on errors. Run the check again. INSTALLED means the recorded checksum, six tables, five indexes and system role are present. Skip installation if already installed. Stop on any discrepancy or SQL error. Check prior migrations and any existing project objects before continuing.
* **Configured CLI** — On a database with verified migration history through 012, run `pnpm db:apply`. This runs **every missing migration**. Investigate earlier gaps before using it. The web scripts only install 013. The preflight reports 008 and 012 history separately because manual installs may have the structures without a history entry. Do not invent history rows.

Deploy Engr after verifying 013. No credentials or additional services are required. For an application rollback, restore the previous Worker and keep the additive tables and history intact. Preserve a backup of any new work before considering database restoration.

## First project

1. Under **Users**, set up the employees. The new **Internal technician** system role grants no general access. Keep contractor technician accounts in their existing portal. Under **Locations**, confirm an active location manager with site confirmation rights.
2. An **engineering manager** opens **New project**, chooses dates, budget and PM, then uses **Team** to assign the engineer and internal technicians. Owners and admins with the same management permissions can also administer projects. The PM appointment applies only to this project and can be changed with a reason.
3. The **PM** or engineering manager adds tasks. Choose one employee or one prequalified contractor per task. Choose a different reviewing engineer. Optionally link an asset and request from the same location. Each predecessor must finish before the next start date and be accepted before work can begin. Use **Needs my action** for the next review or assignment.
4. An **internal worker** submits progress, time, optional evidence and internal costs. Each file can be a PDF, JPEG, PNG or WebP up to 2 MB. A manager with cost approval rights must independently review internal costs. A rejected cost needs a new reference on resubmission.
5. For a **contractor**, create the work order through the existing request or procurement process. Link the matching order from the task. Each order can fund only one task. Existing release, contractor acceptance, technician dispatch, job card, site confirmation and financial controls still apply. The contractor chooses its technician. Both portal users see only their linked work after release. Replace a cancelled or rejected order from the task. Creating a project task alone does not dispatch an order.
6. The **engineer** checks submitted work or a closed contractor order. The **PM** accepts each milestone or returns it for revision. Compare approved and pending costs with budget under **Costs**. Contractor costs count once. Whole-bill payments appear separately, including when a bill covers several jobs. Finance can review costs. A viewer sees schedules and tasks without project financial controls.
7. The **PM** submits handover after task acceptance, internal cost decisions and contractor settlement. Each contractor task requires an approved cost and a fully paid linked bill. There is no zero-charge waiver. The location manager accepts or returns the work. A separate engineering manager verifies handover and closes the project. Closed projects are read-only. The history records actions and timestamps. Subsequent changes in the finance system remain visible in the live cost view.

## Verification

Use `node --experimental-strip-types test/projects.test.ts`, `pnpm db:schema:check` and `pnpm run build`. The integration tests use disposable local databases. To regenerate the web scripts from migration 013 run `node --experimental-strip-types db/projects-web.ts`. Capture changed SQL with `node tools/restore-db-assets.mjs --capture <path>` before running the restore or test scripts.
