# Retiring PostgreSQL

**Decision, 11 December 2026:** the owner retired PostgreSQL. Production has run on Firestore since the September cutover ([status](firestore-implementation-status.md)). Firestore becomes the only persistence driver. PostgreSQL code is removed in the stages below.

Until the last stage lands, `pnpm test` still needs PostgreSQL for the tests that have not moved yet. The pre-cutover archive of the old production database stays in the installation's own storage; nothing in this plan deletes it.

## Rules while the retirement is in progress

- New persisted behavior goes to `packages/firestore` only, behind a port in `packages/persistence`. Don't add a PostgreSQL adapter for it.
- The PostgreSQL schema is frozen at `0177_e7_commitment_person`. `pnpm check:migrations` fails on any later migration.
- A change to an existing PostgreSQL path is allowed only to keep it compiling or its tests passing until the stage that removes it.

## Inventory at the decision

Counted on main at `027d3032d`:

| What                                                | Size                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packages/db`                                       | about 86,000 lines of TypeScript and 178 migrations (`0000`–`0177`)                                        |
| Non-test files outside `packages/db` that import it | 187 (core 65, application 31, agent 30, tools 11, modules 6, web 1, scripts 43); 164 import runtime values |
| Test files that import it                           | 310                                                                                                        |
| `PERSISTENCE_DRIVER` branches outside tests         | about 336; `apps/web/lib/server.ts` alone has 63                                                           |
| CI                                                  | the verify shards, the Firestore job and the build smoke each start PostgreSQL 17                          |
| Deploy                                              | `deploy.yml` and `infra/gcp/release.sh` still accept `postgres` and `auto`                                 |
| Local                                               | the Compose `db` service and `DATABASE_URL` in `.env.example`                                              |

The most-used runtime imports are Drizzle tables (`tasks`, `conversations`, `messages`, `memories`, `agents`), `createDb`, and the `createPostgres*` repositories. Every code job already runs on Firestore: `firestoreCodeJobUnavailable` excludes none.

## Stages

Each stage is one PR or a short series. CI stays green after every PR.

0. **Freeze.** Freeze the migration journal and update the agent guide and architecture notes. _This PR._
1. **Deploy path.** `deploy.yml` and `release.sh` accept only `firestore`; drop the PostgreSQL backup and migration images. Deploys are disabled and the owner runs releases, so this has no production effect until the next release.
2. **Web.** Remove the PostgreSQL branches in `apps/web` (`lib/server.ts`, server actions, mobile routes). Delete pages and routes that have no Firestore implementation; `proxy.ts` already blocks them in production. The allowlist then describes the whole app.
   - 2a, done: the iPhone API route handlers (`app/api/mobile/v1`), the document upload and the release probe have no PostgreSQL branch. Where a route still reaches persistence through `lib/server.ts` (chat cards, People reconnect, Today ports), the dual composition there remains until 2b.
   - 2b: `lib/server.ts` and the `lib` helpers, with the web tests that still use the disposable PostgreSQL database. It lands in slices: identity and installation; chat and generated cards; memory and people; mail and obligations; calendar, calls and phone; settings and pulse.
     - Identity and installation, done: `getAgentIdentity`, `getAgentTimezone`, `getModelProviderPorts` and `getWorkspaceSettings` read Firestore only. So do the helpers whose PostgreSQL arm depended on them: the iPhone person agenda, the Activity checklist correction, and the Activity pulse phone-hold and card-rating readers. The News Settings and household Calendar integration tests no longer run their PostgreSQL legs, and the PostgreSQL route test for checklist correction is gone; the emulator route test covers it. The PostgreSQL branches left in those tests and the News fixture go in stage 4.
     - Chat and generated cards, done: `getChatApplication`, `getGeneratedCards`, `getCardRefresh`, the saved assistant message reader behind the commitment and security cards, the delivery notice reader and the invitation RSVP card read Firestore only. No PostgreSQL-mode test reached them, so no test changed. Left for later slices: the chat history page's PostgreSQL stage diagnostics (2c), the Workspace chats section, which goes with the rest of the PostgreSQL Workspace reader, and the cost-approval turn parking.
     - Memory, done (the first half of "memory and people"): the owner memory commands, memory organizing, imports and the import overview, knowledge graph fact add and correct, recall surfacing, and the owner memory editor readers (editor view, recovery session, snapshot, correction authorization) read Firestore only. The snapshot reader test lost its two PostgreSQL cases.
     - People, done (the second half): relationship cadence, the iPhone People directory page and the contact relationship context read Firestore only. The four People reconnect integration tests (cadence, encounter, text receipt and weekly reconnect) no longer run their PostgreSQL legs; the PostgreSQL branches left in them go in stage 4. The reconnect encounter's Calendar read goes with the calendar slice.
     - Mail and obligations, done: the email obligation repository (security reviews and email obligations), the payroll source, the commitment reminder service, the commitment due-occurrence check and the household mail consent runtime read Firestore only. The household mail consent's installation binding is unchanged, so links and states issued earlier stay valid. The household mail consent and payroll integration tests no longer run their PostgreSQL legs; the PostgreSQL branches left in them go in stage 4.
     - Calendar, calls and phone, done: the iPhone calendar ports, the derived health ports, the calls ports, the household Calendar consent runtime, the Google Calendar connection runtime and the reconnect encounter's Calendar read use Firestore only. A new emulator test (`lib/mobile-calls.emulator.test.ts`, in the Firestore suite) covers `GET /api/mobile/v1/calls/{id}` with PostgreSQL offline. The household Calendar consent, derived health and school rhythm integration tests no longer run their PostgreSQL legs (school rhythm reads Calendar connections through that runtime); the PostgreSQL branches left in them go in stage 4.
     - Settings, done (the first half of "settings and pulse"): the Home weather, school reminder, saved places, sleep window, quiet hours, daily alert limit, Pulse kinds, noticing health, leave trip, weekly audit and household handoff settings use Firestore only. No PostgreSQL-mode test reached them, so no test changed. The News profile, saved News search and scheduled News readers keep their PostgreSQL branch: the frozen replay scorecard requires S28 evidence on both drivers, and S28's PostgreSQL leg drives them. They go when the scorecard drops its PostgreSQL leg in stage 4.
     - Pulse, cost approvals and the remaining helpers, done (the second half): the provider billing cache, cost-approval turn parking and the cost approval service, Today, the school rhythm and weekly care plan services and their household contacts, the audit investigation, self-repair and task discovery readers, artifact download, and the MCP connection, authorization and OAuth management helpers use Firestore only. What stays for 2c: `getApplication` and the PostgreSQL application facade, which pages and Server Actions still call; the page-facing browse, Workspace, documents and research readers; readiness during a PostgreSQL restore rehearsal; and the News helpers kept for the replay scorecard.
   - Done ahead of 2b: the CI browser smoke (`pnpm smoke:mobile`) runs the built web app on the Firestore emulator. It seeds a disposable installation, points `DATABASE_URL` at a closed port so any page that still reaches PostgreSQL fails, and deletes the installation afterwards.
   - 2c: pages and Server Actions, and any remaining check that still runs the web on PostgreSQL.
     - People and Memory browse: the People directory and dossiers, Knowledge library and map, About, Memory hub, and writing voice use the existing Firestore readers. They retain the owner, erasure and editor fences.
     - People and Knowledge Server Actions: contact and occasion edits, voice updates, owner-card refresh, graph curation and source reads use the existing Firestore commands and queries. Action authorization, invalidation and durable reads continue through the same entry points.
     - Goals, packs, skills, documents, import, suggestions and the chat list, done (slice A): their pages and Server Actions use Firestore only, and the chat list no longer records PostgreSQL stage diagnostics. The goals and skills action tests and the product visual fixture now run the Firestore path; the fixture checks that each of the four pages it renders shows its synthetic row.
     - Anomalies, improvements and document detail, done (slice B): `lib/workspace-reviews.ts` (the anomaly and improvement pages, their actions and mobile routes, and the weekly missed-signal reports) and `lib/document-detail.ts` (the web and mobile document routes) read and write Firestore only. No test reached their PostgreSQL branches.
     - The PostgreSQL application facade, done: `getApplication` and `createApplication` in `lib/server.ts` had no callers left after slice B and are deleted, with `listPostgresWeeklyMissedSignalReports`. The web tests no longer mock the facade.
     - Profile privacy: the shared web and mobile memory export and erasure use the Firestore owner repositories directly. The web and mobile confirmation paths still protect erasure and share the same durable asset cleanup.
     - Settings mutations: identity, notification preferences, schedules, standing approvals and connected-tool changes use their existing Firestore owner paths.
     - Costs: the signed-in dashboard and cap form use the Firestore ledger and budget commands. Cap updates still dispatch through the Firestore wake outbox, and the dashboard keeps pending estimates separate from recorded and provider-reported amounts.
     - Activity and mobile paging: Activity reads, commands and telemetry, the shell presence poll, and the paged mobile Workspace and document lists use the existing Firestore records and owner fences. The authenticated checklist cancellation and skill and import continuation tests run on the emulator.
     - Owner commands: approvals, browser editor, mobile memory correction, contact field import and the family occasion review use their existing Firestore adapters. Release, restore, owner and operation receipt checks still apply.
3. **Agent and config.** Remove the PostgreSQL composition from `deps.ts`, `executor-deps.ts`, the poller, the task runner, and the internal and webhook routes. `PERSISTENCE_DRIVER` accepts only `firestore`, then goes away.
   - Done ahead of stage 3: CI's build smoke no longer uses PostgreSQL. `pnpm smoke:agent` starts the bundled agent on the Firestore emulator against a disposable installation, with `DATABASE_URL` pointing at a closed port and outbound network denied, and requires `/ready` to report a ready Firestore installation. The browser smoke then runs in the same job.
4. **Tests.** Move the tests that use the disposable PostgreSQL database to the Firestore emulator or in-memory ports, one package at a time. The persistence contract suites drop their PostgreSQL leg.
5. **Core, application, tools and modules.** Remove direct Drizzle table use and the PostgreSQL repositories and fences (`createPostgres*`, `assertPostgresInstallationOwner`, `lockPostgresPrivacyObservationFence`). Firestore seeding takes over the default schedules from `packages/db/src/seed.ts`.
6. **Scripts.** Delete the PostgreSQL-only operational scripts (cutover, recovery, visual QA seeds) and port any that are still used.
7. **Removal.** Delete `packages/db`, its Drizzle configuration, the Compose `db` service, the CI PostgreSQL steps and install scripts, and the `DATABASE_URL` settings. Update the README, the architecture and system references, and the commands in `AGENTS.md`.

## After the retirement

Local development and self-hosting need a Google Cloud project with Firestore, or the Firestore emulator for development and tests. The README's minimal-installation section changes in stage 7.
