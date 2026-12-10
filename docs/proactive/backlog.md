# Backlog: phases 1–5

Short specs for every item after Phase 0. Before starting one, promote it to a full brief using the template below, and add it to a `phase-N-briefs.md` file. Write the brief against current `main`, read the code it names, and confirm that the root cause still holds.

Brief template:

```markdown
## <ID> · <title>

**Goal.** One sentence on the outcome for the owner.
**Evidence.** What was observed, with no personal data.
**Root cause.** file:line references and the mechanism.
**Change.** Numbered steps; both persistence drivers where relevant.
**Tests.** Which suites, and which new cases.
**Done when.** Measurable acceptance.
**Out of scope.** What this PR must not touch.
```

## A · Platform (remaining)

| ID  | Spec                                                                                                                                                                                                                                        | Key code                                                                                                                                                                              | Done when                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A6  | Guard against promises without action: a reply that claims an action ("I'll delete it now", "removed") must match a tool call in this task, or say it can't                                                                                 | `packages/core/src/workflow/response-contract.ts`, `executor/finalize.ts`; delete and cancel tools exist (`packages/tools/src/google/calendar.ts`, `packages/tools/src/reminders.ts`) | Cancel and delete requests call the tool or decline                               |
| A8  | Truthful "Needs you": count with the list's own query; allow archiving `needs_attention` in Firestore; bulk "clear stale"                                                                                                                   | `packages/application/src/dashboard.ts:27-30`; archive path from `apps/web/app/api/mobile/v1/activity/[id]/route.ts:402`                                                              | Dashboard count equals list count; archive works                                  |
| A9  | Firestore parity for every route the phone calls. Estimated-cost routes were admitted in #934. Remaining: `recall/sources/*`, `workspace/sections/{costs,memory}`; add a test that enumerates `APIClient.swift` paths against the allowlist | `apps/web/proxy.ts`, Firestore adapters, [firestore-web-route-inventory.md](../firestore-web-route-inventory.md)                                                                      | No 503 on any iOS path                                                            |
| A12 | QA isolation: the QA harness refuses the production URL; a separate QA installation; a dry-run cleanup script for QA chats, memories, people and documents                                                                                  | QA scripts under `scripts/`, `packages/tools/src/question-regression`                                                                                                                 | Production holds only the owner's data                                            |
| A14 | Brief calendar answers: multi-day events under the requested day; one coverage line with Sync now; at most 600 characters before the cards                                                                                                  | `packages/core/src/workflow/calendar-agenda.ts` (~1436), `packages/persistence/src/phone-calendars.ts:162`                                                                            | "What's on today?" is 600 characters or fewer, plus cards, with the right heading |

## B · Data coverage

| ID  | Spec                                                                                                                                                                                                                            | Key code                                                                                                                         | Done when                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| B1  | Calendar connection health; a phone warning when Google disconnects                                                                                                                                                             | Google calendar connection, H4                                                                                                   | Warning visible within an hour of disconnect                           |
| B2  | Household calendar setup: classify each calendar (household, spouse, work as free/busy, on-call import, school, activity, holidays, ignore) with a purpose                                                                      | Calendar module, iOS settings, `calendar.list_calendars`                                                                         | Every calendar classified; spouse calendar used only with consent (G4) |
| B3  | Reliable iPhone snapshots: fix the post-cutover publisher mismatch; `BGAppRefreshTask`; coverage banner with Sync now                                                                                                           | `apps/ios/Assistant/System/PhoneCalendarSharingCoordinator.swift:158-250, 421-451`, `Info.plist`                                 | Snapshot under 24 h old on 95% of days                                 |
| B4  | Contacts import (opt-in): birthdays, dates, relations → People and occasions after review                                                                                                                                       | New iOS `ContactsSync`, mobile route                                                                                             | 90% of family birthdays present; no duplicates                         |
| B5  | Places (home, schools, work, venues); home-place weather fallback; optional significant-change location                                                                                                                         | `apps/ios/Assistant/System/LocationManager.swift`, `ambient.ts`, `places`                                                        | Weather every day without a fresh ping                                 |
| B6  | Hourly forecast at each outdoor event's place and time                                                                                                                                                                          | `ambient.ts` (`fetchWeather`)                                                                                                    | Outdoor events in the next 72 h carry a forecast                       |
| B7  | News: `newsProfile` and a feeds module. Public `web.search`/`web.fetch` stay readable after a task is tainted, within source-trust limits. `web.search` is already `autonomous`; the taint gate is `authorizedPublicSourceRead` | New module (see [architecture.md § Adding a module](../architecture.md#adding-a-module)), `packages/tools/src/dispatcher.ts:458` | Daily digest needs no approvals                                        |
| B8  | HealthKit (opt-in): sleep, wake, steps, workouts → `deviceDaily`                                                                                                                                                                | New `HealthSync.swift`, entitlements, usage strings, mobile route                                                                | Wake time known by 7:00 on 90% of opted-in days                        |
| B9  | Mail coverage: verify forwarded ingest; optional read-only OAuth on the owner's mailbox                                                                                                                                         | Google module, H4                                                                                                                | Mail scored every day; health green                                    |

### B1 · Personal Google Calendar connection health

The managed health monitor checks the linked personal grant at minutes 15 and 45. Migrate untouched active schedules and preserve owner-customized and paused schedules. Use the existing refresh lease to check the current grant and skip accounts that are disconnected or already need reconnect.

An explicit revocation preserves the account and makes the reconnect warning available on the phone within an hour on a healthy managed schedule. A temporary provider outage is shown as unavailable and retried on the next run. Noticing reads stored health. Denied consent preserves the warning. Successful same-account reconnect clears the active warning and retains the original Notifications message. Push delivery follows the existing health alert policy. Verify with both disposable stores before an authorized check on the owner's iPhone.

### B3 · Calendar background refresh

The iPhone calendar sharing screen offers a separate opt-in for background refresh. iOS chooses when to run it, so **Sync now** remains available. Reviewing or replacing the shared calendar selection clears the background opt-in so the new consent can be reviewed and enabled explicitly.

Local acceptance covers registration and bounded rescheduling, a cold start with the saved calendar publisher, permission and consent checks, cancellation, and a server read that reconciles an uncertain upload. Calendar snapshot verification requires the paired server to support the authenticated readback. Owner evidence still needs an ordinary iOS background launch with the app unopened, the original post-cutover pairing investigation, and a daily canonical freshness series. Measure the share of eligible opted-in days with a confirmed capture strictly under 24 hours old at a fixed cutoff.

## C · Understanding

| ID  | Spec                                                                                                                                                                                                                                                                     | Key code                                                                                                                 | Done when                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| C1  | `signals` store with dedupe and supersession ([target-design.md §3.1](target-design.md#31-signals))                                                                                                                                                                      | `packages/persistence`, `packages/db`, `packages/firestore`                                                              | Contract suite green in both drivers                                       |
| C2  | Email taxonomy v2 and extractors: bill, statement, renewal, delivery, appointment, school notice, invitation/RSVP, schedule change, gift received; `security` only with evidence (#910 added prompt guidance); thread-aware triage (no reply the thread no longer needs) | `packages/modules/src/google/email-importance.ts:23-33`, `email-sync.ts`, `packages/core/src/memory/email-extraction.ts` | 90% correct on a labelled sample of 200 synthetic or owner-labelled emails |
| C3  | Close by evidence: payment closes bill; reschedule or cancellation closes appointment and commitment; sent reply closes "draft an email"                                                                                                                                 | Commitments, signals                                                                                                     | Synthetic paid-bill and owner-rescheduled cases close automatically        |
| C4  | People cleanup: merge duplicates, reject non-people names, ages 0–110, normalized relationships, the owner in People                                                                                                                                                     | People repositories, extraction prompts                                                                                  | Duplicate rate under 2%; "Who is my daughter?" answers correctly           |
| C5  | Rebuild occasions from memory birth facts, People, Contacts, "X's birthday" events and anniversaries; review email occasions held in quarantine; an owner confirmation flow (since #910 only confirmed occasions reach the briefing)                                     | `packages/core/src/memory/occasions.ts`, `packages/firestore/src/occasion-tools.ts`                                      | Every household birthday and the anniversary present and confirmed         |
| C6  | Household model and `eventFor`/`driving` inference (title prefix, attendee, calendar, confirmation); school rhythm                                                                                                                                                       | `calendar-household-day.ts` V2, `calendar-agenda.ts`                                                                     | 95% of family events matched to the right person                           |
| C7  | Time-off model: school breaks, public holidays, on-call, out-of-office → coverage gaps                                                                                                                                                                                   | New code job                                                                                                             | Break-week gaps computed with the day that lacks cover                     |
| C8  | Relationship cadence: last contact from mail, calendar and texts; tiers; intervals                                                                                                                                                                                       | People projection                                                                                                        | At most 3 explainable reconnects a week                                    |

## D · Moments

Each kind follows [target-design.md §4](target-design.md#4-moment-engine-v2): candidate, score, lead policy, ledger key, shadow mode first, benchmark scenario.

| ID  | Spec                                                                                                                                                                                                                     | Done when                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| D1  | Framework v2: candidate shape, consequence-based scoring replacing calendar salience for family events, two horizons, per-kind lead policy. `life-awareness` findings become ledger candidates instead of direct notices | Tests per kind for firing, lead time and dedupe; the overlapping-family-appointments scenario fires |
| D2  | 14-day change detection and change digest                                                                                                                                                                                | Changes up to 14 days out found within 20 minutes                                                   |
| D3  | Conflict proposals: who is free (both parents), travel times, one suggestion, a draft text to the spouse behind approval                                                                                                 | The benchmark conflict scenario yields a proposal                                                   |
| D4  | Leave-by with live traffic (`maps.directions`)                                                                                                                                                                           | Alert at drive time + 10 minutes for events with a place                                            |
| D5  | Weather impact on outdoor events and activities                                                                                                                                                                          | Rain at 60% or more at an outdoor event gives an evening and morning card                           |
| D6  | Occasions and gifts: T-21 idea, T-10 order or ship-by (international lead times), T-1, T-0 "wish them", thank-you after a gift                                                                                           | The benchmark's abroad-birthday scenario yields a ship-by card about 2 weeks out                    |
| D7  | Money: bill due or overdue, renewal heads-up, paycheck, unusual charge (as money, not security)                                                                                                                          | Paid bills stay quiet; due bills fire 3 days before                                                 |
| D8  | School: early dismissal, closures, breaks and coverage, forms and deadlines                                                                                                                                              | The early-dismissal-week scenario fires the evening before                                          |
| D9  | Home and car: delivery today, service due with a booking link, missed appointment                                                                                                                                        | Each fires once                                                                                     |
| D10 | Weekly reconnect suggestions                                                                                                                                                                                             | At most 3 a week, with accept, snooze and never                                                     |
| D11 | Personal news digest: at most 5 items, each with why it matters                                                                                                                                                          | Daily, without approvals; mute and "more like this"                                                 |
| D12 | Sleep-aware delivery and wind-down                                                                                                                                                                                       | No ambient pings in the sleep window; the stack follows wake                                        |
| D13 | Proposed situation packs for holiday weeks, trips, birthdays with gifts                                                                                                                                                  | A holiday-week pack proposed about 10 days ahead                                                    |
| D14 | Grounded dream anticipations become moments                                                                                                                                                                              | Shown only with source facts                                                                        |

### D3 · Household conflict proposal

Start with [S03](golden-signals.md#signal-injection-benchmark). Take two
overlapping obligations from the ordinary C6 household agenda. Verify separate
free/busy coverage for each adult and an explicit origin and destination for
each trip. Propose one split when both drives and appointments fit. Show the
driver’s checked calendar window, the two travel estimates, and who would cover
each appointment. Treat missing attribution, free/busy coverage, or a required
route as an unresolved conflict.

In Settings → Household driving, the owner confirms which appointment they
will keep, which appointment they would hand off, their starting address,
their selected calendar availability sources, and the adult's text number.
The owner gives the private link to the other adult. That adult signs in with
their own Google account, confirms use of their primary calendar’s busy times
for the displayed window, and enters their starting address. They can use the
same link to stop sharing. Provider free/busy access is required separately.
The app makes no invitation send.

The morning briefing proposes one split only when both trips and appointments
fit the checked calendars. A usual-driver preference supplies no permission
to read a calendar or send a text. Accepting opens the ordinary approval for
the exact recipient and message. Dispatch rechecks fresh calendar, travel,
availability consent and the running task. An edited payload or changed
authority requires a fresh suggestion. The existing dispatcher owns the
durable effect and replay behavior. The briefing checks consent again after
phrasing and commits the handoff suggestion and message under the same plan
revision. Prior driving suggestions and exact approval summaries stay out of
new briefing recaps. A withdrawal during composition does not remove unrelated
sections, including an independently eligible venue forecast.

Local verification uses scripted identities and calendar and route responses.
It exercises Settings, the adult link, the wake briefing, and the usual
suggestion and approval routes on PostgreSQL and Firestore. The transport is
a fake recipient sink. Migration 0146 stores the driving plan. The normal
briefing also needs C6's separate attribution extension at 0148, after the
frozen C5 migration at 0147. B2 settings continue to store only the calendar
and purpose. The general G4 Settings preview has a separate grant.

## E · Delivery and iOS

| ID  | Spec                                                                                         | Key code                                                                                                   | Done when                                                       |
| --- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| E1  | One morning stack, assembled in code, triggered after wake (HealthKit, or first app open)    | `briefing.ts`, `schedules.ts:689` (`maybeFireWakeBrief`)                                                   | Within 15 minutes of wake on 95% of days                        |
| E2  | Evening look-ahead uses verified moments. The commitment pass runs beside the prompt.        | `packages/core/src/proactive/evening-look-ahead.ts`                                                        | Routine and incomplete nights stay quiet                        |
| E3  | Weekly review (Sunday 18:00) and monthly renewals                                            | New code job                                                                                               | Sunday stack with week-ahead logistics                          |
| E4  | Card actions: Add to calendar, RSVP, Text spouse (approval), Snooze, Done, Not useful        | `apps/ios/Assistant/Components/CardActions.swift`, `GeneratedCardBlocks.swift`, `MessageBubble.swift:2098` | At least one action on 80% of cards                             |
| E5  | Settings on the phone: sleep window or quiet hours, caps, kinds, and a Noticing card from H4 | `apps/ios/Assistant/Views/MoreView.swift`, `proactive-health.ts`                                           | The owner can see why it's quiet and tune it                    |
| E6  | Internal notices (self-repair, health, reflections) go to Activity, not chats                | `executor/notices.ts`, repair and dream posters                                                            | Owner chats carry only owner-relevant notices                   |
| E7  | Per-person and per-day views                                                                 | iOS People and Today                                                                                       | One tap from a person to their agenda, occasions and open items |
| E8  | Actionable push categories (Snooze, Done, Open)                                              | `apps/ios/Assistant/System/NotificationManager.swift`                                                      | Actions work from the lock screen                               |
| E9  | More shows meaningful automations only, not 22 internal jobs                                 | `MoreView.swift` (`scheduleRow`)                                                                           | Shows Morning brief, Evening look-ahead, Weekly review          |

## F · Conversation quality

| ID  | Spec                                                                                                                                                  | Key code                                                                                | Done when                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| F1  | Tools: `memory.forget`, `contacts.update`, `occasions.update`, `occasions.delete`                                                                     | `packages/tools/src`, `packages/firestore`                                              | Forget, edit and correct by chat work end to end         |
| F2  | Routing: topic and importance watches, recurring digests to schedules or goals, working cancel and delete paths; never claim "I cannot set reminders" | `packages/tools/src/watches.ts`, planner prompts                                        | The failing round-2 workflows pass as scripted tests     |
| F3  | Reply integrity: replies tagged with their task; streamed text equals saved text                                                                      | Executor, chat status route                                                             | No mismatch in 100 sampled turns                         |
| F4  | Dictated email bodies stay verbatim; a rewrite shows as a diff on the approval card                                                                   | `packages/modules/src/google/module.ts:296-302`, `packages/core/src/voice.ts:138`       | "This is a test." stays verbatim                         |
| F5  | Follow-up context and spoken register; say what's missing instead of asking the question back                                                         | Context assembly, spoken prompt                                                         | Golden multi-turn tests pass                             |
| F6  | Model evaluation for proactive synthesis, household logistics and email extraction                                                                    | [model-evaluation.md](../model-evaluation.md), `packages/tools/src/question-regression` | A role change backed by evaluation evidence              |
| F7  | Relative dates ("next two weeks", "this Thanksgiving") in every calendar and mail path                                                                | Calendar and mail read intents                                                          | No "can't safely search that period" for relative ranges |

## G · Trust and privacy

| ID  | Spec                                                                                                                         | Done when                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| G1  | Sensitive-topic filter (health, intimate, finances) for unrelated answers and briefings (owner chat and scheduled briefings) | A seeded sensitive fact never appears in an unrelated answer |
| G2  | Health data minimization: on-phone summaries, explicit consent, 30-day retention, never saved to memory automatically        | Privacy review passed                                        |
| G3  | Permissions live in policy, not memory: migrate permission-like memories into reviewable standing approvals, or delete them  | No permission-like memories                                  |
| G4  | Household consent: spouse calendar and mail only with consent; visibility rules in Settings                                  | Documented and visible                                       |

G1's first slice covers fresh private booking lookups and their mail-derived daily briefing entries.
It projects booking logistics before answer or card composition, excludes older chat context for those
lookups, and answers an explicit deposit question from one verified booking thread. The text projection
keeps supported booking values and headings from mail, including a ticket confirmation title when an
owner cancels a separate reminder in the same request. Dates, times, references, and addresses use
bounded source spans. The deterministic booking card validates each displayed span separately and keeps the most complete
matching check-in or checkout. Conflicting times or incomplete reads leave the card unsaved. A request for hotel details or a card
can include a single verified reservation total from the current booking. The total stays out of
model inputs, narrow lookups, and briefings. Explicit trip and history reads keep their own
source contracts. Routine briefings use fixed labels for booking mail, date labels, booking tasks
and suggestions, and calendar occurrences matched to a booking. They use a deterministic headline
when displaying booking information.

The calendar slice covers ordinary owner agendas and scheduled briefings. Recognizable health,
intimate, and financial details, plus provider-marked private events, display as Busy. Times,
overlaps, and ordinary entries remain visible. A specific time question can name one matching
authorized event from complete current calendar results while keeping unrelated details out.
Ordinary owner chat also projects recognized unrelated details from earlier conversation, retrieved
memory, owner context and private mail evidence before model use and publication. A related request
uses its current owner-authored subject and the existing source authorization. Scheduled briefings
screen their generic highlights, date labels, commitments, tasks, approvals, goals, watches and
suggestions separately from the source-verified booking, bill, household, school and gift paths.
This controls disclosure from supported inputs. Storage and historical records remain under their
existing owner controls.

The Firestore reviewed-note removal route resolves embeddings only for commands that require them.
The reviewed removal uses owner session, impact preview, confirmation and the canonical receipt.
The owner’s decision about an actual note and the standing-policy inventory remain open.

## H · Evaluation

| ID  | Spec                                                                                                                                                                             | Done when                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| H1  | Golden-signal benchmark harness ([golden-signals.md](golden-signals.md))                                                                                                         | Runs in CI; baseline recorded |
| H2  | Weekly missed-signal audit: compare a sample of real data with delivered moments; file the top misses (runs in the owner's installation; its output never enters the repository) | Weekly top-5 misses           |
| H3  | Proactive telemetry per kind: produced, held and why, delivered, dismissed, useful, cost                                                                                         | Visible in Costs or Activity  |
