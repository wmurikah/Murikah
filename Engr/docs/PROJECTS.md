# Projects

Open **Projects → Project register** at `/projects`. Each project covers one location, one delivery model (Internal, Contractor or Mixed) and one budget in the organisation's base currency. The **Schedule** shows dependencies, task progress and target dates in the EAT calendar. Overall progress is the average of non-cancelled tasks. Tasks have equal weight.

## Rollout

Back up the Engr database and test on a copy before deploying the Worker. Run `node tools/restore-db-assets.mjs` from Engr to materialise the SQL files if installation scripts were skipped. Choose one migration path.

* **Turso Web** — Run `db/turso-web/16_check_projects.sql` first. For READY, run **all** of `db/turso-web/17_apply_projects.sql` using Drizzle Studio’s default transaction batch. Select and execute the whole file together. The console supplies the transaction. Run the check again. INSTALLED means the recorded checksum, six tables, five indexes and system role are present. Skip installation if already installed. Stop on any discrepancy or SQL error. Check prior migrations and any existing project objects before continuing.
* **Configured CLI** — On a database with verified migration history through 012, run `pnpm db:apply`. This runs **every missing migration**. Investigate earlier gaps before using it. The web scripts only install 013. The preflight reports 008 and 012 history separately because manual installs may have the structures without a history entry. Do not invent history rows.

Deploy Engr after verifying 013. No credentials or additional services are required. For an application rollback, restore the previous Worker and keep the additive tables and history intact. Preserve a backup of any new work before considering database restoration.

## Operational work and project work

Ordinary requests, repairs and scheduled maintenance remain under **Operations**. Use **Projects** when work needs a shared budget, dependencies and handover. In a register that includes project work, filter **Work type** for Project or Operational. Linking a record keeps its existing dispatch, approval and payment steps in place. Project details are visible only to authorised users. **Needs my action** separates operational tasks from the project queue.

## Assign project roles

Open **Administration → Roles → Project roles** or choose **Project roles** on the Edit Engineer screen. Choose **Assign roles** beside an active or on-hold project. You can also open **Projects → Project register → select a project → Team**.

* **Project manager** replaces the current PM. Choose an eligible employee and enter a reason. The change is recorded in History. For a new project, select the first PM when creating it.
* **Engineer** and **Internal technician** add eligible staff to the team. Assign work separately in Tasks. Reassign unfinished work before removing someone from the team.
* The location manager comes from Locations. Contractors are selected per task and assign their own technicians.

Appointments apply to one project. The organisation permission matrix stays unchanged. The default Owner, Administrator and Engineering Manager roles can manage teams. The Roles shortcut requires Roles access and the existing project management grants (Manage engineer routing assignments and View work orders). A platform owner uses their assigned role and grants in the selected organisation.

## Try one sample

As an engineering manager, select **Try a sample project**, choose a location and select **Create sample project**. This saves one 21-day solar backup installation plan per organisation with six tasks and a practice budget of 1,500,000 in the base currency. The PM, reviewers and workers are selected randomly from active eligible accounts. At least two eligible engineering staff and a third engineer or internal technician are needed. Each task has a separate worker, reviewer and PM. The location manager stays independent.

Open **Sample** in the register to work on the plan. DEMO-001 stays separate from live counts, queues, notifications, requests, assets and work orders. Its assignments and changes are saved and audited. Renaming it keeps the sample designation. Creating it again returns the same record.

## Editing

* Managers can use the pencil beside a project or open **Team → Edit project** to change the name, PM, dates, budget, location and delivery model. Linked work fixes the location. Existing tasks must fit the new dates and delivery model.
* Managers and PMs can use the pencil in the schedule or **Tasks → Edit task** to revise planned and in-progress tasks, including assignments and dependencies. Return submitted work for revision first.
* Enter a reason when changing a record. Only a cost’s submitter with continuing task access can correct a pending internal cost from its task or the Costs tab. Approved costs and closed projects stay locked.

## First live project

1. Under **Users**, set up the employees. The new **Internal technician** system role grants no general access. Keep contractor technician accounts in their existing portal. Under **Locations**, confirm an active location manager with site confirmation rights.
2. An **engineering manager** opens **New project**, chooses dates, budget and PM, then uses **Team** to assign the engineer and internal technicians. Owners and admins with the same management permissions can also administer projects. The PM appointment applies only to this project and can be changed with a reason.
3. The **PM** or engineering manager adds tasks. Choose one employee or one prequalified contractor per task. Choose a different reviewing engineer. Optionally link an asset and request from the same location. Each predecessor must finish before the next start date and be accepted before work can begin. Use **Projects → My project tasks** for the next review or assignment.
4. An **internal worker** submits progress, time, optional evidence and internal costs. Each file can be a PDF, JPEG, PNG or WebP up to 2 MB. A manager with cost approval rights must independently review internal costs. A rejected cost needs a new reference on resubmission.
5. For a **contractor**, create the work order through the existing request or procurement process. Link the matching order from the task. Each order can fund only one task. Existing release, contractor acceptance, technician dispatch, job card, site confirmation and financial controls still apply. The contractor chooses its technician. Both portal users see only their linked work after release. Replace a cancelled or rejected order from the task. Creating a project task alone does not dispatch an order.
6. The **engineer** checks submitted work or a closed contractor order. The **PM** accepts each milestone or returns it for revision. Compare approved and pending costs with budget under **Costs**. Contractor costs count once. Whole-bill payments appear separately, including when a bill covers several jobs. Finance can review costs. A viewer sees schedules and tasks without project financial controls.
7. The **PM** submits handover after task acceptance, internal cost decisions and contractor settlement. Each contractor task requires an approved cost and a fully paid linked bill. There is no zero-charge waiver. The location manager accepts or returns the work. A separate engineering manager verifies handover and closes the project. Closed projects are read-only. The history records actions and timestamps. Subsequent changes in the finance system remain visible in the live cost view.

## Verification

Use `node --experimental-strip-types test/projects.test.ts`, `pnpm db:schema:check` and `pnpm run build`. The integration tests use disposable local databases. To regenerate the web scripts from migration 013 run `node --experimental-strip-types db/projects-web.ts`. Capture changed SQL with `node tools/restore-db-assets.mjs --capture <path>` before running the restore or test scripts.
