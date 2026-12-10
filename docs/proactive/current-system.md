# How proactive behavior works today

Snapshot of `main` at `dca4009` (Nov 18, 2026). It includes #910, which connected admitted mail and life context to the proactive readers. Production observations are from Nov 18 and may predate the deployment of #910. The production installation runs with `PERSISTENCE_DRIVER=firestore`. Line numbers drift; search for the named symbol when a reference no longer matches.

Prior work to read alongside this page: the [proactive awareness audit](../audits/proactive-awareness-2026-11-07.md) and the [live proactive audit](../audits/proactive-live-audit-2026-11-07.md) from Nov 7, which led to #910.

## 1. Runtime

- **Agent** (`apps/agent`): composition root (`apps/agent/src/deps.ts`), executor, and the scheduler sweep, which runs every minute and fires due schedules. Code jobs dispatch from `packages/core/src/memory/jobs.ts`; model-loop tasks run through `packages/core/src/workflow/executor.ts`. The Firestore maintenance sweep (`apps/agent/src/firestore-sweep.ts`) also creates missing system schedules.
- **Web** (`apps/web`): the mobile API under `apps/web/app/api/mobile/v1`. In Firestore mode `apps/web/proxy.ts` admits an explicit allowlist and answers everything else with `503 "This web surface is unavailable in Firestore mode."` The route inventory is in [firestore-web-route-inventory.md](../firestore-web-route-inventory.md).
- **iOS** (`apps/ios`): reads mostly through `GET /api/mobile/v1/workspace`, posts chat turns to `POST /api/mobile/v1/chat`, and publishes the phone's calendar snapshot and location pings.
- **Firestore runtime gaps** are tracked in [firestore-agent-runtime-inventory.md](../firestore-agent-runtime-inventory.md).

## 2. Schedules

Seeded in `packages/db/src/seed.ts` (`scheduleSeed`, line 209); cron times are owner-local.

| Schedule               | Cron            | Kind                                                  | What it does                                                                                                                          |
| ---------------------- | --------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pulse`                | `*/20 * * * *`  | code job `pulse.check`                                | Proactive moments in the next 6 hours (§4.1)                                                                                          |
| `ambient-refresh`      | `*/30 * * * *`  | code job `ambient.refresh`                            | Location and weather snapshot (§3.4)                                                                                                  |
| `daily-briefing`       | `45 7 * * *`    | code job `briefing.compose`                           | Deterministic morning briefing (§4.2)                                                                                                 |
| `life-awareness`       | `0 11,17 * * *` | **model task**, $0.50 budget                          | Twice-daily cross-source review (§4.4). Added by #910                                                                                 |
| `tomorrow-check`       | `30 19 * * *`   | deterministic code job with an owner-local date check | Saves verified next-day findings in one private notice.                                                                               |
| `email-extraction`     | `20 */4 * * *`  | code job `email.extract`                              | Facts, dates and occasions from scored mail (§3.2)                                                                                    |
| `memory-extraction`    | `0 22 * * *`    | code job `memory.extract`                             | Facts from the day's conversations                                                                                                    |
| `memory-consolidation` | `30 22 * * *`   | code job `memory.consolidate`                         | Dedupe and resolve per entity                                                                                                         |
| `open-loop-sweep`      | `35 */6 * * *`  | code job `memory.sweep_loops`                         | Commitments and open loops                                                                                                            |
| `dream`                | `30 0 * * *`    | code job `dream.run`                                  | Overnight reflection, "anticipations" with a 7-day TTL (`packages/core/src/workflow/dream.ts:46`)                                     |
| `self-repair`          | `*/15 * * * *`  | code job `self.repair`                                | Investigates failed tasks; see A7 for the real cadence                                                                                |
| others                 |                 | code jobs                                             | graph sync, curiosity (one question a day), segmentation, anomaly scan, skill reflection, self-improve, self-maintain, health monitor |

- `morning-brief` (`30 7 * * *`, a model task) was retired in the seed (`seed.ts:211-216`, "do not re-add this") but **is still enabled in the production Firestore schedules** (A10).
- `maybeFireWakeBrief` (`packages/core/src/workflow/schedules.ts:689`) can start `daily-briefing` (`WAKE_BRIEF_SCHEDULE`, `:677`) on the first app open before the cron.
- `life-awareness` is defined once in `packages/persistence/src/proactive-awareness.ts`. PostgreSQL seeds it; Firestore installations get it from `ensureAwarenessSchedule` (`apps/agent/src/awareness-schedule.ts:10`, called from `firestore-sweep.ts:117`). Owner edits and pauses are preserved.
- The built-in `tomorrow-check` runs at 19:30 owner-local. The job keeps the stored schedule identity, time and pause. Owner-authored templates keep their configured instruction.
- The job reads active, actionable promises from the owner’s retained chat evidence. It leaves quiet, incomplete and stale results without a commitment card. It rechecks the current schedule, commitment and cited owner messages when saving. The saved message is keyed by owner and target local day. It consumes neither morning briefing eligibility nor Pulse admission, and has no phone delivery leg.
- The Calendar pass confirms recurring cancellations and moves against the provider and retains the original and replacement dates. Two complete reads must agree on explicit all-day closures in selected School calendars and on overlaps between distinct busy events the owner accepted.

- Directly admitted delivery reschedules and opted-in school-form cutoffs are checked again at publication. Current school and care permissions and a verified coverage assessment are required for early pickup and gaps. Incomplete sources stay quiet while independent verified findings can still appear. General mail obligations, ordinary blank-calendar gaps and unconfirmed schedule changes have no deterministic finding.

## 3. Sources

### 3.1 Calendar

- Google calendars come through the google module (`packages/tools/src/google/calendar.ts`). iPhone calendars come through a snapshot the app publishes (`apps/ios/Assistant/System/PhoneCalendarSharingCoordinator.swift:158-250, 421-451`), on foreground refresh and, with a separate opt-in, when iOS runs the calendar background task. The task checks the paired owner, publisher, installation, consent generation and permission before collecting the selected calendars. The authenticated readback confirms persisted snapshot availability without returning events.
- Agenda answers and coverage lines: `calendarAgendaSummary` (`packages/core/src/workflow/calendar-agenda.ts:1437`) and `packages/persistence/src/phone-calendars.ts:162`.
- Household view: `CalendarHouseholdItemV1` (`packages/persistence/src/calendar-household-day.ts:29-42`) types `eventFor` and `driving` as the literal `'not_stated'`. The schema exists; nothing infers who an event is for or who drives.

### 3.2 Mail

Mail is ingested and moved through a stage machine in `packages/firestore/src/email-sync.ts` (PostgreSQL: `packages/db/src/email-sync-repository.ts`), driven by `packages/modules/src/google/email-sync.ts`:

```text
pending_classification → classifying → pending_score → scoring → score_prepared
   → message_persisted → complete            (needs_attention on failure)
```

- **Readiness (since #910).** Readers use `emailIngestReadable` (`packages/persistence/src/email-ingest-readiness.ts`; SQL twin `emailIngestReadableSql` in `packages/db/src/email-ingest-readiness.ts`). A row is readable at `complete`, or at `message_persisted` when it is an authenticated direct-mode source with a prepared score. Before #910 every reader required `complete`, which direct ingress never reaches (`completeForwardedIngest`, `email-sync.ts:2386`, is forwarded-only), so extraction, briefing and pulse saw no mail.
- **Extraction** (`FirestoreEmailExtractionRepository.pending`, `packages/firestore/src/email-extraction.ts:42-63`) reads readable rows with `extractedAt == null`, and reads automated bodies from `emailObserverSources`. Its pending counter (around `:323`) counts only readable rows, so a row stuck in an earlier stage is still invisible (A11).
- **Scope.** Forwarded observation now includes archived received mail, but never sent, draft, spam or trash (`packages/modules/src/google/email-observation-scope.ts`).
- **Scoring** (`packages/modules/src/google/email-importance.ts`). Categories are `security, financial, travel, appointment, commitment, personal, transactional, bulk, other` (`:23-33`). Since #910 the prompt resolves dates against the message's received time and doesn't treat automated school, family or sports notices as security (`:161-162`). Importance at or above `EMAIL_INGEST_NOTIFY_THRESHOLD` alerts the owner as an ambient notice, which also texts (§5).
- In Firestore mode `email.extract` quarantines occasions (see the runtime inventory).

### 3.3 Web and news

The B7 owner Settings panel saves news topics, place labels, and one public HTTPS RSS source. Enabling a saved address authorizes only that exact feed. A later read checks the current owner, installation, and saved source before fetching and before displaying the result. The reader makes one guarded GET without redirects, credentials, or secondary fetches. PostgreSQL 0159 adds the owner profile table. Firestore stores the equivalent installation-scoped document. Missing or transferred authority starts inactive. The optional `feeds` module installs the reader in the owner-web registry. Disabled installations can reopen saved preferences and revoke sources. The reader uses no approval or notification path, and a future job needs its own invocation authority. D11 owns daily digest delivery.

General web discovery still uses the dispatcher. After a task reads untrusted input, further public reads can require approval. The existing exact-plan exceptions live in `authorizedPublicSourceRead`.

### 3.4 Location and weather

- `refreshAmbientSnapshot` first uses a usable phone ping. If none exists, it can use the town or city the authenticated owner saved and enabled in Home weather under Settings. Home weather is labeled separately from current location. It expires at Home’s local date boundary and the cached result is bound to the saved choice’s revision. Disabling or removing Home immediately stops serving its cached forecast. With neither source, the job clears the snapshot. Daily Home weather still needs observation across actual days. Settings also lets the owner confirm, edit and remove named schools, workplaces and regular venues by address. Those addresses support owner review and workspace transfer. Home weather uses the separate Home opt-in.
- Event forecasts in the Daily Briefing are off by default. With `GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED` enabled, a separate read looks 72 hours ahead using detail calendars the installation owner explicitly selected through the personal Google connection. Google must confirm that the same account owns each source. Work free/busy, Ignore, unselected calendars, phone mirrors, separately shared adult calendars and assistant calendars without established authority are excluded. Agenda attribution (C6) and sharing Titles and times (G4) grant no location access.
- Event forecasts have separate sections for the next 36 hours and hours 36–72. The ordinary agenda and conflict window stay at 36 hours. Apple Maps receives the address of a unique owner-confirmed saved place. Open-Meteo receives the coordinates for hourly weather at the venue. The briefing displays the saved label and reports unconfirmed places, unavailable weather hours and incomplete calendar coverage. The job rechecks source authorization and the confirmed place before provider requests and every publication attempt. Booking privacy rules also apply to venue lookups. Home weather keeps its own location and opt-in.
- In the Nov 18 audit, WMO code 75 produced “heavy snow” with a daily range of 8–13 °C. The weather parser now checks unrounded temperatures. A daily minimum above 3 °C makes a snow code uncertain in that day’s forecast, current conditions and hourly detail. An uncorroborated snow code produces one diagnostic per provider response (A16).

### 3.5 Device

`apps/ios/Assistant/Info.plist:50-55`: `UIBackgroundModes` is `audio` only; location is when-in-use; calendar access exists. There is no HealthKit, Contacts, Reminders or Motion integration.

## 4. Producers

### 4.1 Pulse (`packages/core/src/proactive/pulse.ts`)

- Moment kinds: `event-lead`, `mail-action`, `practice-change`, `bill-due`, `commitment-due`, `situation-change`, `calendar-unverified`, `calendar-cancelled`, `calendar-moved`, `calendar-declined`. On iPhone, More → Services → Noticing → Pulse moment kinds edits which routine Pulse notices can be created. A disabled kind creates no in-app notice or phone alert. Committed notices and linked security incidents retain their existing behavior.
- The ordinary interruption window is six hours. The [D2 local preview](d2-calendar-change-digest.md) observes a separate 14-day horizon before interruption pacing and shows confirmed changes in Notifications.
- Pacing: `MIN_GAP_MINUTES = 60` (`:107`), `DEFAULT_DAILY_CAP = 6` (`:118`), `MAIL_MIN_IMPORTANCE = 4` (`:134`). Moments are keyed in the `proactiveMoments` collection (`packages/firestore/src/pulse.ts`), so nothing is said twice. See [durable-pulse-admission.md](../durable-pulse-admission.md).
- **Event-lead only fires for salient events** (`legacyEventLeadMoments`, `:410-465`). Lead is 45 minutes when salience includes a place ("it is at …"), otherwise 15. Salience (`packages/core/src/proactive/calendar-salience.ts`) sums `unanswered 3, travel 2, unusualHour 2, externalOrganizer 1, crowded 1, long 1, allDay 1` against `SALIENCE_THRESHOLD = 3`; group calendars count as no organizer.
  - So a child's appointment with no location scores 0, and a school conference with a location scores 2. Neither can ever produce a lead alert.
  - An evening block that runs late and long scores 4.
  - Observed on Nov 18: two overlapping family appointments in the afternoon, and every pulse run reported `quiet (no-candidates)` (D1, D3).
- Overlaps are not a moment kind; only the briefing mentions them.

### 4.2 Daily briefing (`packages/core/src/workflow/briefing.ts`)

- **Private T−21 gift idea.** A confirmed birthday and a manually saved People preference can ground one private card 21 owner-local days before the birthday. The local mapping covers watercolor painting and birdwatching. A current “No gifts” note withholds the idea. The briefing saves the card reference and a person/year receipt together. Reopening the briefing resolves the current source and removes the idea if its source has changed.

- **Private gift thank-you.** In People, save a relationship note linked to the confirmed sender, for example “Gift from Avery Fixture arrived on 2031-12-31.” A morning briefing can prompt the owner to thank the sender through three owner-local days after the date. Correct or forget the original note if the arrival was canceled or recorded in error. The suggestion stays in the owner's briefing, and the saved receipt prevents another prompt for the same sender and date or for the same revised note. The Firestore reader depends on the repository's manual-relationship-note index. A dated arrival confirmed in authenticated direct owner mail can use the same private prompt and person/date receipt. The card identifies email as its source. Revoked mail authority or a hidden canonical message removes that mail-based item on reopen.

- A wake or cron occurrence can publish on its intended owner-local date. If the worker resumes on a later day, it records the unpublished occurrence as aborted. A previously committed briefing remains available through its original receipt. When the scheduler itself misses a day, the next sweep advances to the current day’s slot without consuming that day’s early wake.

- **Morning stack.** The ordinary foreground and cron paths share one daily briefing occurrence. A current grounded invoice due this morning takes the first ranked slot. The remaining slots prioritize time-specific items with a stable tie-break among verified shipments revised to today, source-backed promises due today, and consequential confirmed Calendar commitments. The saved message holds at most seven ranked cards alongside the existing briefing context, including security notices and approvals. A one- or two-card stack is saved and recorded as below target. With no ranked cards, existing consequential briefing context can still be delivered. A routine day stays quiet, and unavailable coverage remains explicit. An optional model chooses the lead from wording derived from the selected cards. If Calendar or commitments change again during the publication recheck, the briefing keeps only reconfirmed items from those sources and rebuilds the stack. Independently verified content can still publish. Consented wake ingestion and the real-day arrival measure remain open.

- **Saved moment ledger.** Shipments (`delivery-today`) and grounded invoices (`bill-due`) use the shared proactive-moment ledger. Their claims and the briefing message are saved together. Invoice admission uses the same key as Pulse. Promises and Calendar cards use the owner commitment and scoped Calendar readers respectively, with publication-time checks. Their cards persist in the briefing message without additional moment ledger entries.
- **Composition.** Deterministic, with no tools (`:97`): agenda, coverage, overlaps, weather (from the ambient snapshot), needs-you, mail worth reading, "coming up" (dates extracted from mail), goals that moved.
- **Life context** (since #910). `briefingLifeContext` (`packages/core/src/proactive/life-context.ts`, called at `briefing.ts:1091`) adds up to six upcoming occasions and up to five open commitments. Occasions must be owner-confirmed or owner-sourced and inside their lead window (capped at 30 days). Commitments are due within 7 days, or undated and stale.
- **RSVP reminders.** The first eligible Daily Briefing at least 48 hours after the original invitation can include one source link for a still-authorized, unanswered invitation. The digest records the reminder with the published card. A reminder alone does not push or initiate a reply.
- **Missing sections.** Bills, school, news, people and holidays.
- **Times.** Card times come from `formatTime(value, timeZone?)` (`packages/core/src/workflow/response-cards.ts:200`); without a zone they render in UTC. iOS prints `item.time` verbatim (`apps/ios/Assistant/Components/BriefingCardView.swift:226-234`) (A13).

**Weather impact (D5).** With D5 and B6 enabled, the default Evening look-ahead evaluates tomorrow at 19:30 owner-local when the default weather schedule is active at the same time. A separately timed weather schedule keeps its own occurrence. Both paths share the evening rain receipt. A same-night pre-cutover D5 message also counts for the event occurrences it displayed. The ordinary `daily-briefing` evaluates today at 07:45 or on its earlier wake occurrence. Each reads a fresh forecast for the verified venue and start hour using B6's calendar and saved-place authority. Events with an unverified start or venue and events that have already started are ineligible. A morning event that starts before the ordinary briefing can receive the evening heads-up only.

D5 uses the UK Met Office global 20 km ensemble via Open-Meteo. Each preceding-hour interval must have all 18 liquid-rain samples in millimeters. A member counts at 0.1 mm or more. The unrounded fraction must be at least 60%. Each saved card records the model, interval, member counts and both thresholds. This estimates the share of forecast runs with measurable rain. The estimate represents the forecast grid cell associated with the venue. The evening heads-up is saved in-app. The morning item is part of the existing briefing.

### 4.3 Occasions and others

- **Occasions**: People → Review family occasions previews saved People dates, linked Memory facts, an optional Contacts vCard, and, when requested, verified owner-owned personal Google calendars selected as Household in B2. Phone calendar sharing has no family-occasion consent and is outside this review. Use a person’s relationship to resolve calendar names. Confirm a date for each person or enter a corrected date. People shows the saved dates that a confirmation will replace. Independently named anniversaries remain saved. A date already used by a named anniversary requires resolving that record before confirming the family anniversary. Quarantined claims stay out of discovery, and deceased birthdays stay out of briefing prompts. Source coverage can be incomplete. Older non-quarantined owner-sourced records remain eligible under the existing briefing rule until reviewed.
- **Birthday ages.** New and changed birth dates with a year must be real dates and imply a current age from 0 through 110 on the UTC calendar. People shows the birthday without an age when the year is unknown or the upcoming age is outside that range. Existing confirmed dates stay saved until an explicit correction; reimport and background observations cannot replace them.
- **Watches, suggestions**: [anticipation-layer.md](../anticipation-layer.md). Owner chat supports named-sender, explicit inbox topic, and importance watches for incoming inbox mail. Importance watches use the committed authenticated-inbox triage result.
- **Situation packs**: [situation-packs.md](../situation-packs.md). Pulse can propose a Thanksgiving-week plan when selected Calendar evidence establishes a school break. Pulse can also propose a plan for a confirmed, owner-linked flight departure. D13 birthday proposals remain open.
- **Dream anticipations (D14)** let Dream nominate one authenticated, sender-authored invoice due that local morning. Scheduled Daily Briefing rechecks the exact mail revision and unpaid state at publication and saves the card and ledger claim with the same bill moment key used by Pulse. Free-text Dream notes stay in the inspection ledger. The invoice row does not trigger a push on its own. Dream can also prioritize one saved owner promise due today in the ranked morning stack. The publication transaction rechecks the promise and its cited owner messages and records the same due occurrence that Pulse uses.

### 4.4 `life-awareness` (model-loop review, since #910)

Runs at 11:00 and 17:00 with the general executor and a $0.50 budget. Its instruction (`packages/persistence/src/proactive-awareness.ts`):

- recalls memory, goals and the next 30 days of occasions;
- runs one public web search before reading private sources;
- reads every calendar for the next 14 days and two days of mail;
- connects these and sends at most one `owner.notify` with up to three grounded observations, or stays silent.

Selection, prioritization and cross-run dedupe live in the prompt, not in the `proactiveMoments` ledger, and its notice is ambient, so it also texts until A17. In the target design its findings become ledger candidates (D1).

## 5. Delivery

```text
producer / executor
   └─ notifyOwner(input)                         composeOwnerNotifiers  apps/agent/src/deps.ts:649
        ├─ dashboard leg  → primary chat         dashboardOwnerNotifier deps.ts:314, shouldMirrorIntoPrimary deps.ts:276
        └─ out-of-band    → policyGatedOutOfBand deps.ts:624 → evaluateOutOfBandPing (nudge policy)
               ├─ push (APNs)
               └─ SMS        notifyOwnerBySms   packages/modules/src/sms/channel.ts:377-423
```

- `notifyOwnerOfDeliveredAnswer` (`packages/core/src/workflow/executor/notices.ts:41`) sends **every answer that finishes in the background** as an `ambient` notice. The dashboard leg copies replies from secondary chats into the primary chat (A4). The SMS leg texts the owner the first 480 characters (A17).
- Nudge policy (`packages/core/src/proactive/nudge-policy.ts:9-28`): quiet hours and the ambient daily cap are "both off until opted in (an absent prefs row allows everything)". The owner can edit both under More → Services → Noticing on iPhone. The health card counts recorded phone holds by reason. Kind preferences apply earlier, at Pulse admission.
- In November, SMS was the largest cost line in production, ahead of all model calls.
- In Firestore mode a `destination: 'notifications'` post throws (`packages/core/src/chat.ts:612-628`), so everything lands in the primary chat.
- iOS renders proactive alerts as a card with no actions (`apps/ios/Assistant/Components/MessageBubble.swift:2098`, `proactive-alert`) (E4).

## 6. Costs and admission

- Unpriced model calls create "unknown" reservations that stay held. Firestore keeps one global `heldMicros` counter (`packages/firestore/src/costs.ts:254-278, 383-476`). The admission check compares `daily spent + held + pending` with the **daily** cap (`:472-474`), but the daily reset clears only spent. PostgreSQL sums every `held`, `dispatching` and `unknown` reservation regardless of age (`packages/db/src/cost-repository.ts:148-160`). `expireEstimatedCostGrant` (`costs.ts:626`) leaves unknown children held. Holds therefore accumulate across days until they exceed the cap, and every non-critical task parks (A1).
- Parked work: `parkForBudget` (`packages/core/src/workflow/machine.ts:169`). `waiting_budget` clears only on the period reset (`packages/core/src/workflow/schedules.ts:512`), not when the owner raises the cap (A2). The parked notice (`packages/core/src/cost.ts:155`) says the cap is "exhausted" even when it is mostly held, not spent.
- Estimated-cost approval: [estimated-cost-approval-contract.md](../estimated-cost-approval-contract.md).

## 7. Conversation paths that break proactive answers

- **Clarification binding** (`packages/core/src/workflow/owner-intent.ts:228-250`, merged at `:878-890`). After the assistant asks a clarifying question, `clarificationAnswerStatus` returns `'answer'` for any next message that doesn't match a short list of refusal or "unrelated" openers. A new, unrelated question is appended as `Owner clarification answer: …` to the old request, and the planner answers the old one (A15).
- **Fold after park** (`foldOwnerRepliesSincePark`, `packages/core/src/workflow/executor/seed.ts:324`, called at `executor.ts:1192`). When a task parked for approval resumes, every owner message posted in the meantime is folded into it, and the task may answer the newest message instead of its own (A15).
- **Checklist dedupe** (`packages/core/src/workflow/request-checklist.ts:189-192`). Planner-proposed spans are compared with spans that already had trailing punctuation stripped, so "X." and "X" become two items, one of which never completes. `executor/finalize.ts:584` then marks the task unfinished, and `response-contract.ts:1120` writes "Completed: … Still needed: …" (A5).
- **Relative periods**: calendar reads refuse "next two weeks" with "I can't safely search that calendar period" (F7).
- **Voice rewrite of dictated bodies**: `packages/modules/src/google/module.ts:296-302` → `packages/core/src/voice.ts:138` (F4).

## 8. Known defects

Observed in production on Nov 18, 2026, unless marked as fixed in code since.

| Symptom                                                                                            | Root cause                                                                                                                                                                                                                                                                  | Item   |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Every non-critical task parked as `waiting_budget` at $0.00 spent; morning briefs missing for days | Holds exceed the daily cap (§6)                                                                                                                                                                                                                                             | A1, A2 |
| 2.6-day silent outage with no alert                                                                | No watchdog or canary                                                                                                                                                                                                                                                       | A3, H4 |
| Replies from secondary chats appear in the primary chat                                            | Dashboard leg mirrors task answers (§5)                                                                                                                                                                                                                                     | A4     |
| A text message for every background answer                                                         | Ambient answer-ready notices reach the SMS leg; nudge policy off by default                                                                                                                                                                                                 | A17    |
| Successful single actions reported "not completed"                                                 | Checklist dedupe (§7)                                                                                                                                                                                                                                                       | A5     |
| "I'll delete it now", but no tool call is made                                                     | No promise-without-action guard                                                                                                                                                                                                                                             | A6     |
| Self-repair rows every minute                                                                      | `apps/agent/src/repair-schedule.ts:42-52` sets `nextRunAt = now` while follow-ups exist                                                                                                                                                                                     | A7     |
| Dashboard "Needs you" count differs from the list; archive returns 409                             | `packages/application/src/dashboard.ts:27-30` counts every row; the list scans the newest 500; the archive path (`archiveActivityWithRepository`, called from `apps/web/app/api/mobile/v1/activity/[id]/route.ts:403`) refuses `needs_attention` with `no_longer_retriable` | A8     |
| Phone screens get 503                                                                              | Proxy allowlist (§1); estimated-cost routes fixed in #934                                                                                                                                                                                                                   | A9     |
| Two morning briefs; one titled with its raw internal prompt and leaking internal notice text       | Retired `morning-brief` still enabled in Firestore                                                                                                                                                                                                                          | A10    |
| Email facts, dates and occasions never extracted (0 per run)                                       | Readers required `complete` (§3.2). **Fixed in code by #910**; verify after deploy; stuck rows still invisible                                                                                                                                                              | A11    |
| QA chats, people and memories in production                                                        | The QA harness can target the production installation                                                                                                                                                                                                                       | A12    |
| UTC wall times in cards                                                                            | §4.2                                                                                                                                                                                                                                                                        | A13    |
| "What's on today?" answers of 20,000+ characters with the wrong day heading                        | Agenda renders every coverage row; multi-day events start their own day card                                                                                                                                                                                                | A14    |
| A question answered with the answer to an earlier one                                              | §7                                                                                                                                                                                                                                                                          | A15    |
| "Heavy snow" at 8–13 °C                                                                            | §3.4                                                                                                                                                                                                                                                                        | A16    |
| No weather on most runs                                                                            | Location-ping dependency (§3.4)                                                                                                                                                                                                                                             | B5, B6 |
| Changes beyond 6 hours require the D2 preview                                                      | §4.1                                                                                                                                                                                                                                                                        | D2     |
| Overlapping family appointments never alerted                                                      | Salience threshold (§4.1); no conflict moment                                                                                                                                                                                                                               | D1, D3 |
| "Who is attending is not recorded"                                                                 | §3.1                                                                                                                                                                                                                                                                        | C6     |
| "Next two weeks" refused                                                                           | §7                                                                                                                                                                                                                                                                          | F7     |
| Invented or reassigned birthdays; duplicate occasions                                              | Bad occasion data; since #910 only confirmed occasions reach the briefing                                                                                                                                                                                                   | C4, C5 |
| A paid bill still remembered as "to pay"                                                           | No evidence-based supersession                                                                                                                                                                                                                                              | C3     |
| A practice-time change classified as `security`                                                    | Prompt guidance **added in #910**; the taxonomy still lacks schedule-change and other life categories                                                                                                                                                                       | C2     |
| Email triage drafts a reply the thread no longer needs                                             | Triage ignores thread state                                                                                                                                                                                                                                                 | C2, C3 |
| A dictated email body rewritten                                                                    | §7                                                                                                                                                                                                                                                                          | F4     |
| News requests stop for approval                                                                    | Taint gate on public reads (§3.3)                                                                                                                                                                                                                                           | B7     |
| A permission stored as a memory ("apply without review")                                           | No policy surface for standing approvals                                                                                                                                                                                                                                    | G3     |
| Sensitive personal facts in unrelated answers                                                      | `packages/persistence/src/card-privacy.ts:12-23` filters secrets only, not topics                                                                                                                                                                                           | G1     |

## 9. Observing production safely

Only with the owner's consent, and read-only by default:

- `GET /api/mobile/v1/activity` (cursor-paged) shows each schedule run's `progress`, such as `pulse: quiet (no-candidates)`, ambient results, or extraction counts.
- `GET /api/mobile/v1/workspace` returns costs (`dailySpentUsd`, `heldUsd`, `unknownAttempts`, `bySource`), repairs and settings.
- Proactive health: `packages/core/src/proactive/pipeline-health.ts` (`assessProactiveHealth`) and `packages/application/src/proactive-health.ts`.

Do not send chat turns, approve, or edit anything in production to test a change. Every chat turn can text the owner (A17), and test turns pollute memory, People and self-repair.

The authenticated Noticing status also reads local evidence for the last successful scheduled Pulse, the Google Calendar connection, the opt-in phone calendar snapshot, cached weather, and urgent text quota. A quiet Pulse writes the same completion receipt as a delivered Pulse. Phone calendar freshness uses the capture time and checks the matching cache against current sharing consent. Weather freshness uses the 90-minute ambient cache and checks its source against the latest usable location or the enabled Home and its local date. The SMS count measures reservations against the owner's local-day limit of three. Noticing reads stored Calendar status. The managed health monitor runs at minutes 15 and 45 and uses the linked personal grant to check Google Calendar access. A revoked grant needs reconnect and retains the linked account. Temporary provider failures show as unavailable and are retried on the next run. Health diagnostics go to Activity. The actionable reconnect message goes to Notifications once per affected connection and remains in history after reconnect. Red checks share one generic push per owner-local day. The push worker checks that a red condition is still open and applies quiet hours and the ambient cap before every send attempt. The independent outage watchdog covers overdue briefings.
