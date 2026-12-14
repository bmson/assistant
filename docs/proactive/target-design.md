# Target design

How the proactive assistant should work once the plan is done. Use it when an item adds data, a moment kind, a delivery rule or a device signal. The current state is in [current-system.md](current-system.md).

## 1. Principles

1. **Deterministic first, model second.** Signals and moments are computed in code jobs from source facts. A model writes wording, and only from verified facts. This keeps the "cannot act outward" guarantee of code jobs and extends what `briefing.ts` and `pulse.ts` already do. Model-loop reviews such as `life-awareness` (#910) stay useful for connecting sources, but their findings enter the moment ledger as candidates rather than notifying directly.
2. **One ledger for everything said.** Every moment, from any producer, goes through `proactiveMoments` (unique key, pacing, daily cap), so the briefing, pulse, look-ahead and weekly review never repeat each other.
3. **Temporal truth.** Every signal has a validity window and can be superseded by later evidence: a payment closes a bill, a reschedule closes an appointment task, a cancellation closes its alert. See [temporal-validity.md](../temporal-validity.md) and [memory-supersession.md](../memory-supersession.md).
4. **Household-aware.** Each event resolves who it is for, where it is, who is free to take it, and travel time. A conflict arrives with a proposal, not "attendance not established".
5. **Sleep-aware and quiet by default.** Delivery windows follow the owner's sleep schedule, falling back to configured quiet hours. Ambient items batch into stacks; only time-critical items interrupt.
6. **Legible silence.** A health signal shows each source is fresh and each producer ran.
7. **Private by design.** Health and contacts are summarized on the phone, and only minimal derived values leave it, with opt-in and retention limits. Sensitive topics never appear in unrelated answers.

## 2. Layers

```text
SOURCES                UNDERSTANDING                 DECISION                    DELIVERY
Google calendars  ┐    signals (typed, superseded)   moment engine v2            morning stack (after wake)
iPhone snapshot   │    + household model             - candidates per kind       interrupts (≤ 1/h, ≤ 6/day)
mail ingest       ├──▶ + occasions (unified)    ──▶  - score and threshold  ──▶  evening look-ahead
contacts (opt-in) │    + relationships                - lead-time policy          weekly review
HealthKit (opt-in)│    + places                       - dedupe, pacing            chat answers, card actions
location, weather │                                                              FEEDBACK → thresholds
news feeds, maps  ┘
                         EVALUATION: golden-signal replay (H1) · weekly audit (H2) · canary (H4)
```

## 3. Data

Every new store is a port in `packages/persistence` with two adapters: PostgreSQL (`packages/db`, Drizzle schema and migration) and Firestore (`packages/firestore`). Both run the same contract suite. Conventions:

- Every document carries `agentId`; queries filter on it first.
- Firestore writes go through `encodeRecord`, which **drops undefined fields**. Write explicit `null` for any field you will query with `== null`; a missing field never matches.
- Mutations in owner data honour the privacy-erasure fence (`assertPrivacyErasureInactiveInTransaction`).
- Declare composite indexes in the Firestore index target (`pnpm firestore:indexes`).
- No personal data in fixtures; use the synthetic household.

### 3.1 `signals`

The invoice and payment records are portable. Workspace export retains canonical signal identities and supersession links. Firestore import uses the same owner, kind, time and subject fields as live signal reads.

```ts
interface Signal {
  id: string;
  agentId: string;
  kind:
    | 'appointment'
    | 'school-notice'
    | 'schedule-change'
    | 'bill'
    | 'renewal'
    | 'payment'
    | 'delivery'
    | 'invitation'
    | 'rsvp'
    | 'gift-received'
    | 'occasion'
    | 'vehicle-service'
    | 'travel'
    | 'weather'
    | 'news'
    | 'time-off'
    | 'commitment';
  subjectPersonIds: string[]; // who it concerns (household roles in §3.2)
  at?: string; // ISO instant the signal is about
  dueAt?: string; // deadline, if any
  window?: { start: string; end: string };
  placeId?: string | null;
  amount?: { value: string; currency: string } | null;
  sourceRefs: Array<{
    kind: 'email' | 'calendar' | 'contact' | 'health' | 'web' | 'owner';
    id: string;
  }>;
  confidence: number; // 0..1, from the extractor
  validFrom: string;
  validTo: string | null;
  supersededBy: string | null; // a later signal that closes or replaces this one
  status: 'open' | 'resolved' | 'dismissed';
  dedupeKey: string; // stable across re-extraction of the same fact
  createdAt: string;
  updatedAt: string;
}
```

Indexes: `(agentId, status, dueAt)`, `(agentId, kind, at)`, `(agentId, dedupeKey)` unique.

The first C1 producer contract covers invoices and paid-in-full receipts. It reads admitted email evidence by ingest row ID and retains the canonical email source ID without copying the message body. Its deterministic signal ID uses agent, kind, and bill identity. Equivalent evidence retains the first committed source reference and validity start. An explicit matching payment atomically records the new fact and closes the selected bill. Producers can filter by kind, person, or a half-open event-time interval, individually or in combination. Each query is scoped to one agent and returns facts valid at the caller's as-of instant. Historical results include canonical replacement metadata. C3 owns automatic matching and integration with producers.

The owner-origin anniversary slice introduces a version 2 signal from an explicitly confirmed family anniversary. Admission checks the exact saved source revision and derives its subject and civil date. The query index uses UTC midnight only to sort civil days. Reads recheck current authority, even for an earlier as-of instant. A corrected, withdrawn, or removed source hides its old signal data. Portable export omits inaccessible versions and drops predecessor links to those versions. The bill, payment and other existing email row formats and IDs retain their version 1 shape.

**C1 anniversary reader rollout.** The email-only reader on main at `a2a562bc34d8be5d12ccf7a3fd9438146c713c13` rejects `kind: 'occasion'` during decoding. A person-only or time-only query on either store can select that row and fail the whole read. The same constraint applies to older recovery or portability tooling that decodes all signals.

The reader bridge installs v2-capable readers with writes disabled by default. The normal runtime keeps this default. Preview and verification can read v2. The maintenance commands below require a per-invocation operator confirmation before admitting a v2 signal or importing a v2 bundle.

Before opening either write path, pin and qualify the exact images of every serving reader and rollback or recovery target on the installed driver with a mixed v1/v2 fixture. Include broad person and time queries and portable export and recovery in the checks. No installed or rollback image has been qualified here. After the first v2 write, roll back only to a v2-capable reader with compatible storage and recovery tooling. Closing the write gate leaves existing v2 rows readable, so it does not make an email-only rollback safe.

**Self-hosted anniversary admission.** Use the upgraded checkout and the installed driver's credentials. For PostgreSQL set `PERSISTENCE_DRIVER=postgres` and `DATABASE_URL`. For Firestore set `PERSISTENCE_DRIVER=firestore`, add `--project-id`, `--database-id` and `--installation-id`, and use Application Default Credentials with `--allow-cloud` for a non-emulator project. Supply the installation's single owner agent ID, the saved occasion ID and the civil year to materialize:

```sh
pnpm workspace:anniversary-signal --agent-id "$AGENT_ID" --occasion-id "$OCCASION_ID" --year 2028
```

Review the civil date and the reported `sourceRevision`. After the reader and recovery qualification above, repeat the command with `--apply --confirm-v2-signal-readers --source-revision "$REVIEWED_REVISION"`. The command revalidates source consent and the revision before writing and reopens the saved signal for its receipt. Repeating the same authorized revision and year returns the same signal identity. If the source changed after preview, review a fresh preview before applying. The command refuses PostgreSQL source-write-fenced apply and Firestore apply during an incomplete workspace import. The operator must leave admission closed while restoring or moving a workspace.

A portable PostgreSQL export can carry v2 facts whose source remains authorized. On a qualified Firestore recovery target, use the normal `workspace:import` preview, then `--write --confirm-v2-signal-readers` with the usual explicit target arguments, followed by `--verify`. The existing activation procedure still applies to an imported installation. Physical backup restore preserves the stored format, so restore only into isolated targets with v2 readers and validate the saved fact and its source before promoting the restored installation.

### 3.2 Household and places

```ts
interface HouseholdRole {
  agentId: string;
  personId: string;
  role: 'owner' | 'spouse' | 'child' | 'parent' | 'relative' | 'caregiver';
  schoolId?: string | null;
  usualResponsibilities: Array<'school-run' | 'activities' | 'medical' | 'meals'>;
  confirmedByOwner: boolean;
}

interface Place {
  agentId: string;
  id: string;
  label: string; // "Home", "School A", "Work"
  kind: 'home' | 'school' | 'work' | 'venue' | 'medical' | 'other';
  lat: number;
  lng: number;
  defaultTravelMode: 'drive' | 'walk' | 'transit';
}

interface SchoolRhythm {
  childId: string;
  schoolId: string;
  schoolName: string;
  calendarId: string;
  placeId: string | null;
  timeZone: string;
  weekdays: number[]; // ISO 1=Monday through 7=Sunday
  careStart: string;
  dismissal: string;
  careEnd: string;
  adjustments: Array<
    { date: string; kind: 'closed' } | { date: string; kind: 'early-dismissal'; dismissal: string }
  >;
}
```

`CalendarHouseholdItemV1` (`packages/persistence/src/calendar-household-day.ts`) grows into V2, with `eventFor: personId[] | 'unknown'`, `driving: personId | 'unknown'`, and `basis` (title prefix, attendee, calendar, owner confirmation). Keep V1 readers working until clients move.

C6 stores household attribution separately from B2 OAuth and calendar choices. Settings bind the current owner, Calendar connection, selection revision, and eligible People IDs. A title prefix, a reviewed attendee identity, or an explicit calendar binding can support attribution. The agenda reports Unknown when evidence is insufficient and Conflicting evidence when current claims disagree. A usual driver is a preference for that subject and calendar. The driver for this event and any sharing grant are confirmed separately.

C6 defaults off through `GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED`. Work stays free/busy-only with either flag setting. Restore preparation leaves C6 settings dormant until the owner reviews and reconfirms them. B2 School classifications remain part of the calendar picker. The separate school settings flow records source permission.

The iPhone School and care editor opens from the child's People record or from a saved School classification in Household Calendar. The owner selects the school calendar, names the school, and confirms the days and school-local hours that need care. The school link keeps its own ID across edits. An optional saved school place carries location only. A closure retains the full confirmed care window. Early dismissal supplies a shorter school day. An unscheduled weekday means no care is required. Clearing a saved record keeps a revision to reject stale edits.

C7 consumes `createSchoolRhythmService(...).readDay(ownerId, childId, date, readSource?)` from `@assistant/application/school-rhythm`. The result is `missing`, `unverified`, `no-care`, or `configured`. A verified day carries the school ID, school-local date and time zone, record revision, and permission for one owner-selected Google school calendar. A configured day includes the normal or adjusted local times. The source permission binds the exact connection, B2 selection, and C6 attribution revision. A change to those revisions requires owner review of existing school settings. The callback receives an `assertCurrent` function to use at provider boundaries. The service rechecks after provider I/O and drops the evidence if the record, role, selection, or live source access changed.

School settings use the existing C6 rollout flag. PostgreSQL 0150 adds the owner-scoped record after G4's 0149 checkpoint. Firestore uses the same record shape. The chosen source must still be classified as School and owned by the connected account. Changing the current Calendar selection or household roles can require reopening the school editor to confirm the source again.

The C7 Google reader should use only that calendar and a bounded date window. C7's Phone Calendar rehearsal adapter uses a separate source and consent path. Weekly caregiver coverage, rota and driving each require their own permissions and evidence. Leave those inputs unverified until their own current permissions and evidence are available.

### 3.3 Occasions, gifts, relationships

- `occasions` (existing): add `sourceRefs`, `confidence`, `confirmedByOwner`, `deceased` on the person. Duplicate kinds for one person and date merge.
- `giftLedger`: `{ personId, occasionId, ideas[], budget, orderedAt, shipBy, status }`. `shipBy` is computed from the destination's shipping lead time.
- Relationship cadence uses the existing canonical People contact. The owner saves a tier and an interval of 1–365 days, and selects one uniquely bound saved sender for the current direct inbox. Legacy contacts start unset. Turning cadence off clears the setting. The mailbox and sender are permission bindings; last observed contact is derived on read from the admitted source.
- The first People preview uses only authenticated, admitted direct mail. It uses the provider receipt timestamp and labels it as observed email. An experience date, a shared sender, an unconfirmed preference, or a different mailbox cannot ground an entry. The calendar follow-up admits only an explicit owner-confirmed encounter from a selected, owner-owned personal detail calendar. Chat reviews the dated occurrence and disambiguated People record. People shows the saved date and permits withdrawal with Calendar offline. Calendar reads can validate the confirmation but do not write it. Weekly reconnect checks the current stored Calendar binding and otherwise falls back to admitted mail. People lets the owner report a direct text exchange with one confirmed person and a unique number verified by the selected-contact receipt. The owner confirms the number and the date and time in the installation time zone. The saved record contains the timestamp and opaque binding. People and weekly reconnect label this evidence as owner-reported. Withdrawal works even after the saved number is unavailable. Personal text history remains unavailable. The existing inbound-text fixture remains limited to the opted-in loopback rehearsal.
- D10 can use `RelationshipCadenceRepository.read(asOf)` and `selectWeeklyReconnects` from `@assistant/persistence/relationship-cadence`. The owner-scoped read returns canonical person IDs, saved preferences, source kind and internal reference for eligible evidence, and source coverage. A successful mail read covers observed mail only. Missing evidence stays unknown, and a bounded read that exceeds capacity reports unavailable. The selector uses the owner's local date and returns up to three people. It ranks due suggestions by days overdue, contact evidence and saved closeness. The weekly batch discounts repeated evidence. Ties use days overdue and then the person ID. D10 checks on Sundays at 10 AM in the owner’s time zone. Weekly delivery requires a separate opt-in and stays in signed-in People. One durable batch per local week holds up to three suggestions, with no push, SMS, or email. Accept records the decision in that batch. Snooze hides the suggestion for 24 hours. A snooze that is still active at the next Sunday check excludes the person from that batch. Never excludes the person from subsequent batches. A change in source permission or a newer eligible interaction removes the stale suggestion from view. The People last-contact label uses the same evidence and leaves the experience timeline available separately.

### 3.4 Device and news

- `deviceDaily`: `{ date, sleepStart, sleepEnd, asleepMinutes, wakeAt, steps, workouts, source }`. Only derived values; 30-day retention; never copied into memory automatically.
- `newsProfile`: `{ topics[], places[], sources[], mutedTopics[] }`.

## 4. Moment engine v2

Extends `PulseMomentKind` (`packages/core/src/proactive/pulse.ts:149-157`). Producers emit candidates; one selector scores, dedupes and paces them.

```ts
interface MomentCandidate {
  kind: MomentKind;
  key: string; // stable: kind + subject + start (+ revision for moved events)
  subjectPersonIds: string[];
  at: string; // the moment the candidate is about
  consequence: 0 | 1 | 2 | 3; // what happens if the owner misses it
  urgency: number; // 0..1, from time to `at` and the lead policy
  confidence: number; // 0..1, from signal confidence and source freshness
  novelty: number; // 0..1, 0 when already said or already known
  text: string; // verified facts only; a model may rewrite wording later
  card: ProactiveCard; // with actions (E4)
  sourceRefs: Signal['sourceRefs'];
}
// score = consequence × urgency × confidence × novelty × ownerPreference(kind)
```

New kinds: `leave-by`, `conflict-proposal`, `change-digest`, `weather-impact`, `occasion-lead`, `gift-ship-by`, `thank-you`, `bill-due`, `renewal`, `delivery-today`, `rsvp-pending`, `school-day-change`, `break-coverage`, `reconnect`, `news-digest`, `sleep-aware-nudge`, `commitment-closed`, `catch-up`.

**Consequence replaces calendar salience for family events.** Today a child's appointment with no location scores 0, so it can never trigger an alert. Consequence is 3 when an event involves a household member and a pickup or drop-off, is medical, or conflicts with another event of the same people. Salience remains a tiebreaker for the owner's work calendar.

Lead-time policy (defaults; owner-tunable):

| Kind                | First mention                            | Reminder                   | Channel                                |
| ------------------- | ---------------------------------------- | -------------------------- | -------------------------------------- |
| `conflict-proposal` | as soon as detected, within 14 days      | morning of                 | stack, then interrupt on the day       |
| `leave-by`          | drive time + 10 min before               | none                       | interrupt                              |
| `school-day-change` | evening before (Sunday for a whole week) | morning of                 | stack                                  |
| `break-coverage`    | 14 days before                           | 3 days before              | weekly review, stack                   |
| `occasion-lead`     | 21 days (idea), 10 days (order)          | 1 day, day of              | weekly review, stack                   |
| `gift-ship-by`      | ship-by minus 3 days                     | ship-by day                | stack                                  |
| `bill-due`          | 3 days before due                        | due day                    | stack                                  |
| `renewal`           | monthly digest                           | 3 days before              | weekly review                          |
| `delivery-today`    | morning of                               | none                       | stack                                  |
| `weather-impact`    | evening before                           | morning of                 | stack                                  |
| `change-digest`     | within 1 hour of the change              | none                       | interrupt when within 24 h, else stack |
| `rsvp-pending`      | 2 days after the invitation              | 3 days before the deadline | stack                                  |

If the three-day RSVP reminder falls before the usual two-day wait, it can be the first mention. A verified invitation requesting an email reply retains the same approval path. The later two-day slot stays quiet for that deadline.

Horizons: candidates within 6 hours may interrupt; candidates within 14 days go to stacks. Calendar diffs cover 14 days (D2). A moved event gets a new key; a cancelled event closes its earlier moments.

## 5. Delivery

| Urgency     | Channels                                                                                           | Rules                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `interrupt` | push; text only for approvals, failures and leave-now                                              | min gap 60 min, at most 6 a day, never in the sleep window except approvals the owner is waiting on |
| `ambient`   | push (silent while the app is open), batched into the next stack                                   | quiet hours, daily cap                                                                              |
| `digest`    | morning stack (after wake), evening look-ahead (non-routine evenings only), weekly review (Sunday) | assembled in code; a model writes the lead line                                                     |
| chat answer | the conversation it was asked in                                                                   | no mirroring (A4), no text (A17)                                                                    |

- The morning stack has 3–7 cards, each saying what changed, why it matters, and one next step.
- Card actions (E4): Add to calendar, RSVP, Text spouse (approval), Snooze, Done, Not useful (with a reason). Actions route through existing tools and approvals; nothing outward happens without approval.
- On Firestore web Chat, an exact saved invoice notice can be snoozed for one day while its admitted source is current. The receipt belongs to that card. The content returns at expiry in the card view without a fresh notification. Superseding mail or matched payment evidence removes the control.
- Feedback (useful, not useful, snooze) adjusts `ownerPreference(kind)`.

## 6. iOS device signals

- **Background refresh**: add `BGAppRefreshTask` (Info.plist `BGTaskSchedulerPermittedIdentifiers`, `fetch` background mode) to publish the calendar snapshot and a location ping, so freshness doesn't depend on the app being open (B3, B5).
- **HealthKit** (B8, opt-in): read sleep analysis, step count and workouts; summarize on the phone into `deviceDaily`; deliver via `HKObserverQuery` with background delivery plus a daily post. Usage strings must explain each type, and Settings needs a per-type off switch.
- **Contacts** (B4, opt-in): `CNContactStore` birthdays, dates and relations → People and occasions, reviewed by the owner before anything is saved.
- **New mobile routes** need: the route under `apps/web/app/api/mobile/v1`, an entry in the Firestore allowlist (`apps/web/proxy.ts`), [firestore-web-route-inventory.md](../firestore-web-route-inventory.md), the runtime support matrix (`pnpm support:matrix:write`), and `APIClient.swift`.

## 7. Evaluation and rollout

- Every new kind ships in **shadow mode** first: candidates are computed and recorded, but not delivered. The benchmark (H1, [golden-signals.md](golden-signals.md)) scores recall, precision and timing before delivery is enabled for that kind.
- Telemetry per kind (H3): produced, held (and why), delivered, dismissed, marked useful, cost.
- Model roles for synthesis are chosen by the role evaluation in [model-evaluation.md](../model-evaluation.md), by cost per successful outcome.
- Each kind has a config flag, so a noisy kind can be turned off without a deploy.
