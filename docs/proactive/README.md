# Proactive assistant program

Engineering companion to the proactive-assistant plan. It gives a coding agent what it needs to pick up one work item cold: how the system behaves today, where each defect lives, the target design, and a brief per item with acceptance criteria.

The product plan itself (goals, priorities, decisions, the owner's real-data benchmark) is kept privately by the owner. **This repository is public: nothing in these documents, in fixtures, or in commit messages may contain the owner's personal data.** Use the synthetic household in [golden-signals.md](golden-signals.md).

Local vehicle review uses `PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED`. It records authenticated direct dealer mail and displays one booking link for a currently due service or an explicitly missed appointment. A missed notice that omits a link can retain the latest verified due reminder's link for the same service cycle when the intervening appointment and link evidence agree. The owner opens the link.

## Documents

| Document                               | Read it when                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [current-system.md](current-system.md) | Before touching any proactive code: schedules, sources, producers, delivery, costs, and every known defect with its root cause |
| [target-design.md](target-design.md)   | Before adding a collection, a moment kind, a delivery rule or a device signal                                                  |
| [phase-0-briefs.md](phase-0-briefs.md) | Working on a Phase 0 item (A1–A5, A7, A10, A11, A13, A15–A17, H4)                                                              |
| [phase-2-briefs.md](phase-2-briefs.md) | Working on a promoted Phase 2 item                                                                                             |
| [backlog.md](backlog.md)               | Working on any later item; promote it to a full brief first                                                                    |
| [golden-signals.md](golden-signals.md) | Building or extending the benchmark (H1, H2), or writing fixtures                                                              |

General repository rules are in the root [`AGENTS.md`](../../AGENTS.md). Package boundaries are in [architecture.md](../architecture.md); the anticipation design that the pulse and briefing came from is in [anticipation-layer.md](../anticipation-layer.md).

Already merged and reflected here:

- **#910** connected admitted mail and life context to the proactive readers. It added the `life-awareness` review, owner-confirmed occasions and open commitments in the briefing, and the mail-readiness fix. Background is in the Nov 7 [awareness audit](../audits/proactive-awareness-2026-11-07.md) and [live audit](../audits/proactive-live-audit-2026-11-07.md).
- **#934** admitted the estimated-cost routes in Firestore mode (part of A9).

## How to work an item

1. Read the item's brief and the sections of `current-system.md` it links to.
2. Re-verify every `file:line` reference against current `main`; the briefs were written against `dca4009` (Nov 18, 2026).
3. Implement behind the existing seams: persistence ports in `packages/persistence`, both drivers (`packages/db` for PostgreSQL with a Drizzle migration, `packages/firestore` for Firestore), and the shared contract suite when the port has one.
4. Add the tests the brief names. Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm test:firestore` when Firestore code changed.
5. One item per pull request. In the description: the item ID, what changed, how it was verified, and what remains.
6. Update the item's row below.

Never test against the production installation. Use the Firestore emulator, the disposable PostgreSQL target that `pnpm test` allocates, and scripted-model tests.

## Phases

| Phase                        | Weeks | Gate to leave the phase                                                                                                                                                  |
| ---------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0. Unblock                   | 1     | Brief delivered 7 of 7 days; no reply leaks into the primary chat; cost holds under 25% of the daily cap; email extraction above 0 per day; no texts for routine answers |
| 1. See                       | 2–3   | Household calendars connected; weather every day; occasions confirmed by the owner; QA data purged                                                                       |
| 2. Understand                | 3–5   | Email classification at least 90% correct on a labelled sample; at least 95% of family events matched to a person; paid bills close themselves                           |
| 3. Act like a chief of staff | 5–7   | Benchmark recall at least 70% and precision at least 70%; morning stack arrives after wake                                                                               |
| 4. Know you                  | 7–9   | Sleep-aware delivery; daily news digest without approvals; weekly reconnect suggestions                                                                                  |
| 5. Learn and plan            | 9–10+ | Recall at least 80%; at least 70% of delivered cards marked useful                                                                                                       |

Critical paths: A1 → A11 → C2 → D7 (money) and B2 → C6 → D3 (conflict proposals).

## Engineering handoff · 2026-11-19

- Budget visibility, parked-work recovery, and briefing continuity. [A1 settlement](https://github.com/bmson/assistant/pull/949), [A2 wake](https://github.com/bmson/assistant/pull/954), [A3 watchdog](https://github.com/bmson/assistant/pull/960), [A3 recovery window](https://github.com/bmson/assistant/pull/970), [A10 legacy brief retirement](https://github.com/bmson/assistant/pull/956).
- Chat isolation, checklist deduplication, and self-repair pacing. [A4 private replies](https://github.com/bmson/assistant/pull/948), [A5 checklist](https://github.com/bmson/assistant/pull/944), [A7 pacing](https://github.com/bmson/assistant/pull/947), [A15 originating turn](https://github.com/bmson/assistant/pull/965), [A15 read isolation](https://github.com/bmson/assistant/pull/969).
- Intake health, local time, weather evidence, and urgent delivery. [A11 mail pipeline](https://github.com/bmson/assistant/pull/957), [A13 owner time](https://github.com/bmson/assistant/pull/952), [A13 Pulse time](https://github.com/bmson/assistant/pull/968), [A16 weather](https://github.com/bmson/assistant/pull/945), [A17 urgent SMS](https://github.com/bmson/assistant/pull/950), [H4 canaries](https://github.com/bmson/assistant/pull/966).
- A13 saved Gmail search and thread rows on iPhone show timed dates in the owner's time zone. Literal dates keep their stated day, and unresolved clocks leave the mail row visible.

The B2 iPhone preview uses the connected personal Google account. It accepts Household, School, Activity and Holidays detail choices for calendars owned by that account and work free/busy choices for readable sources. Unclassified and ignored calendars contribute neither events nor busy times to this preview. The [optional on-call rota](b2-on-call-rota.md) accepts one explicitly selected, owner-controlled source after installation qualification. The picker refreshes per-use [sharing status](g4-household-consent.md) when the sharing profile is available. Broader coverage depends on the calendars and permissions the owner has saved. The choices have their own record on each store so the existing connection payload stays readable by earlier OAuth code.

The B2 reader bridge preserves newer saved purpose values on both stores. A reader that lacks the purpose excludes that calendar before fetching details, reports incomplete coverage, and refuses edits to the affected setup. Use the reader bridge or newer readers when rolling back after new purposes are saved.

Creating School, Activity or Holidays requires `GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED=true` and a version 2 phone request. Version 2 clients can read and remove existing choices with the flag off. A self-hosted production operator must also set `GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_COMPATIBILITY_CONFIRMED=true` after recording the qualification below. Both settings default to false. Set them in the web process environment. The confirmation records the operator’s qualification of that installation.

Record the exact image digests of every reachable reader and approved rollback target, including directly reachable revisions and any services or jobs that use the Calendar connection. Qualify them on the installed storage driver and schema with all three purposes saved. Use the reader bridge or a newer compatible build as the rollback target. Rehearse backup and restore into an isolated installation with compatible tooling, then reopen the same saved choices. Keep PostgreSQL migration 0143 applied when rolling back the binary. Firestore schema version 1 alone does not establish reader compatibility. A pre-B2 OAuth runtime can refresh credentials without touching the separate choices record. A disconnect or reconnect through that runtime can leave the record attached to the previous connection, where the picker will no longer use it.

Keep the flag off while replacing or draining incompatible readers. Before rolling back, close write admission, drain in-flight requests, and restore only qualified images. Turning the flag off does not erase choices or suppress their preview. Clear the compatibility setting when changing the qualified images, rollback targets, or recovery tooling and requalify before enabling again.

The Phase 0 gate requires seven actual days of evidence covering daily briefing delivery, chat isolation, cost holds under 25% of the daily cap, extraction on days with eligible mail, and zero texts for routine replies. Record owner and household opt-ins before using their optional sources or delivery channels.

The A13 web Gmail review preserves literal calendar dates, displays explicit sender timestamps in the owner's zone, and keeps saved mail visible when its date is unresolved.

The local H1 replay at `2dda415724793cb713f7489baabbcd8fea8fd400` covered six of 28 synthetic scenarios on both PostgreSQL and Firestore. Five passed, and S08 recorded a missing revised-date stack item. Each driver measured 7/8 recall, 7/7 precision, and zero quiet violations. The remaining 22 scenarios are unimplemented. Production recall remains unmeasured. [H1 replay](https://github.com/bmson/assistant/pull/972), [D7 bill timing](https://github.com/bmson/assistant/pull/974), [scorecard and coverage](golden-signals.md#running-the-replay).

H1 keeps the original 28 results separate from six companion checks. S02 requires each distinct quiet checkpoint. S19 requires the approved Calendar start to match the accepted invitation date saved by the same database run.

G4 Mail offers an optional Settings view for a separately approved unread count. [Household mail](g4-household-mail.md).

The C2 renewal projection uses authenticated direct mail and retains the admitted owner-scoped source and sender-authored dates. A source that is no longer readable or trusted is ineligible for a renewal notice.

E7’s Today view uses the owner's saved time zone and reads that civil day’s authorized calendars, confirmed occasions and due open commitments. Each source reports its own coverage.
E7’s Open items view shows commitments explicitly linked by the owner from Open loops. Existing commitments start unlinked. The same Open items view also offers actionable reconnect suggestions.

## Status board

E4 invoice Snooze is in review for Firestore web Chat. The [saved-card action](target-design.md) defers a current invoice notice without changing payment state. Saved invoice cards can also open an explicitly declared payment page on the authenticated issuer's own HTTPS host.

New ranked Morning Briefing cards, fired reminders and individual Evening Look-ahead alert cards on Firestore can each be rated. Not useful saves a private reason on the selected card. Eligible shipment and invoice cards keep their feedback control when showing an action receipt. Activity counts eligible and rated cards by kind, including multiple cards in one briefing. Ranked gift ideas and thank-you cards also support feedback while their saved sources remain available.

On a saved Calendar conflict or leave-by alert, the first Not useful vote requires a private reason. Switching to Useful and back keeps that reason on the same visible card. A hidden alert or a reason saved for another card cannot authorize the change.

E4 on iPhone keeps feedback available for mixed Morning Briefing rows, including birthday shipping, preparation and wishes. In Weekly Review, each eligible school, on-call, birthday shipping or holiday shipping row has its own feedback control. A repeated or misplaced marker cannot authorize a rating. Each control still needs a current receipt from the signed-in owner's saved message.

New Firestore school break lead and reminder cards offer private feedback on the exact closure or confirmed coverage gap. Feedback follows the saved occurrence and remains available while the source permissions and any contributing care plan are current.

The Weekly Review also supports private feedback on individual school closures and verified care gaps alongside any renewal ratings. Each control follows its saved row and current source evidence.

Morning Briefing can show an owner-confirmed early pickup from a saved School date adjustment while the same child and selected school remain authorized. A current school notice with the same pickup time keeps its source, and conflicting or incomplete evidence withholds the adjustment. The pickup is shown in the saved briefing.

Fired reminders in web and iPhone Chat offer one-hour Snooze and Mark done. A fired Snooze follow-up opens its own saved reminder and offers Mark reminder done. Its receipt belongs to the follow-up. The original card keeps its Snooze receipt and the recurring schedule stays intact.

The iPhone regression for a fired follow-up uses a synthetic notification captured from the scheduler. It checks the target after sign-in and rejects the original reminder’s receipt when recovering an interrupted Done request.

E8 keeps the newest notification tap while the iPhone checks the receipt for a commitment action. If another alert opens during the initial check, the previous Snooze or Done response cannot redirect the app or submit a stale change. Physical lock-screen delivery still needs verification.

Morning commitment cards and eligible commitments in the ordinary Morning list support Snooze and Mark done. A saved Snooze keeps its original wake on retry. The card offers review when it can no longer verify the current commitment revision. Newly saved ordinary Morning commitment rows on Firestore also offer private usefulness feedback while their original evidence remains visible, including after Snooze or Done. Those votes appear under Commitments due in Activity and are excluded from ranked preferences. Newly saved school form deadlines, RSVP reminders and confirmed advance birthday shipping and gift-order rows in the ordinary Morning list also support private feedback on the exact item. Gift-order feedback stays available while the original confirmed birthday and gift preference authorize the saved reminder.

E4’s saved booking proposal opens a separate review for the personal primary calendar. The reviewed event keeps the saved title and start time, includes no attendees, and checks the booking revision again before creating the event.

The D7 signed transaction import requires an owner-authorized source for one account. The morning briefing saves private notices for posted payroll from the selected originator and for settled purchases above an optional owner-set threshold. The local OFX gateway accepts qualifying exports directly from the institution. [Source setup and receipt contract](payroll-source.md)

The D7 monthly renewal schedule starts disabled. After owner opt-in it runs at 09:00 local time on the first of each month and saves one digest of eligible source-linked items in Notifications.

The monthly digest includes standalone price changes supported by a readable, authenticated renewal email that states both prices. It displays the stated effective date when available and links to the exact admitted source.

On Firestore, the owner can separately turn on **Weekly renewal reminders** in Settings. Weekly Review can then save a reminder exactly three owner-local days before a confirmed renewal. Sunday uses the usual review at 18:00. The Sunday review can show up to seven eligible renewals in one section. A full review can defer one lower-priority logistics item. If all seven logistics items involve time-sensitive care, they all stay in the same message alongside the renewal section. Monday through Saturday have a renewal-only slot at 18:00. Monday recovery and Monday evening share the same receipt. The supplemental slot stays quiet when the grant or source is unavailable and never changes the Sunday review decision. The reminder links to the admitted Gmail message, and the monthly digest retains its separate opt-in. New three-day reminders support private feedback on each saved renewal while the original grant and mail source are current. Activity counts the feedback under Three-day renewal reminders.

The optional missed-signal audit for renewal leads covers Tuesday through Saturday. The reminder schedule can still deliver on Sunday and Monday under its separate grant. Those days stay outside the audit.

New Firestore monthly renewal digests show a separate saved card for each renewal and price change. The owner can leave private feedback on one card while the original monthly occurrence and its Gmail source remain authorized. The digest’s publication history and the separate three-day renewal reminders keep their own receipts.

Status values: `open`, `in progress`, `in review`, `done`. Size: S ≤ 1 day, M 2–4 days, L 1–2 weeks.

People recognizes common household labels on existing cards without rewriting the directory on read. Explicit owner saves normalize equivalent role wording while preserving distinctions such as daughter, child and stepdaughter. Custom relationship labels remain editable.

A13 saved web and iPhone agendas recompute timed rows from stored instants, using the authenticated owner zone when a saved card has no valid zone. Repeated hours carry their UTC offsets. Historical all-day and local labels stay readable.

Saved Calendar conflicts use the card time zone or the authenticated owner zone on web and iPhone. In saved iPhone chat, Calendar details and Sources and details reopen the supporting results under the reply.

A13 notification confirmations use the authenticated owner zone for saved mail snoozes and commitment decisions. The offset distinguishes the two repeated-hour times.

Saved shipment, mail, and commitment Snooze receipts in Chat show the owner-local date, time, and offset when the saved wake time can be resolved.

The person card opens confirmed occasions. Today uses the saved owner time zone and reports unavailable sources separately.

The Scoreboard shows the saved or latest confirmed fetch in the owner’s time zone on web and iPhone.
Generated timelines, journeys, countdowns, freshness and spending review timestamps display in the saved owner time zone. Countdown duration and UTC spending periods keep their existing definitions.

| ID  | Item                                                                   | Phase | Size | Depends on | Status                                                                       |
| --- | ---------------------------------------------------------------------- | ----- | ---- | ---------- | ---------------------------------------------------------------------------- |
| A1  | Reconcile cost holds; holds scoped to their period                     | 0     | L    | —          | Firestore rechecks reservation identity and age before stale cleanup.        |
| A2  | Wake parked work when caps change; honest parked notice                | 0     | M    | —          | done (saving the cap resumed the same eligible task)                         |
| A3  | Outage watchdog and "while I was away" digest                          | 0     | M    | H4         | Catch-up rechecks handled mail. Outage push retries verify the incident.     |
| A4  | Stop mirroring secondary-chat replies into the primary chat            | 0     | M    | —          | in review (private push and Firestore Notifications)                         |
| A5  | Checklist dedupe ignores trailing punctuation                          | 0     | S    | —          | in review                                                                    |
| A6  | Guard against promises without a tool call                             | 2     | M    | —          | done (action replies checked against saved results)                          |
| A7  | Self-repair cadence respects its daily limit                           | 0     | S    | —          | Caps polls at 96, including days with two local midnights.                   |
| A8  | Truthful "Needs you" count; archive needs_attention in Firestore       | 1     | M    | —          | done (matching inbox counts and Firestore attention archival)                |
| A9  | Firestore parity for every route the phone calls                       | 1     | M    | —          | done (iPhone route and method contract)                                      |
| A10 | Retire `morning-brief` in Firestore                                    | 0     | S    | —          | in review                                                                    |
| A11 | Email pipeline: verify #910, census, stall alert                       | 0     | M    | —          | Both mail modes and stall alerts. Daily observation remains open             |
| A12 | Isolate QA from production; purge QA data                              | 1     | M    | —          | in review (disposable smoke and synthetic cleanup preview)                   |
| A13 | Owner time zone in every card                                          | 0     | S    | —          | Owner-zone clocks with a saved-card iPhone fixture.                          |
| A14 | Brief calendar answers                                                 | 1     | M    | —          | in review (inline iPhone calendar sync)                                      |
| A15 | Each turn answers its own message                                      | 0     | M    | —          | in review (originating turns and independent read requests)                  |
| A16 | Weather plausibility                                                   | 0     | S    | —          | in review (daily, current and hourly snow evidence)                          |
| A17 | Texts only for urgent items                                            | 0     | S    | —          | Checks answer-ready expiry again before push submission.                     |
| B1  | Calendar connection health and warning                                 | 1     | S    | —          | in progress (read-only reconnect merged, owner warning open)                 |
| B2  | Household calendar setup and classification                            | 1     | M    | B1         | Verifies saved calendar choices and sharing in six simulator journeys.       |
| B3  | Reliable iPhone calendar snapshots                                     | 1     | M    | —          | Recovers interrupted background receipts. Daily observation remains open.    |
| B4  | iPhone Contacts import (opt-in)                                        | 4     | M    | C4         | Anniversary and normalized family links in review                            |
| B5  | Places and home-place weather fallback                                 | 1     | M    | —          | in progress (Home and Saved places local)                                    |
| B6  | Weather at each outdoor event's place and time                         | 1     | S    | B5         | Per-event hourly weather on agendas and briefings, in review                 |
| B7  | News profile and feeds; public reads without approval                  | 4     | M    | —          | open                                                                         |
| B8  | HealthKit sleep and activity (opt-in)                                  | 4     | L    | G2         | open · [wake refresh consent](b8-phone-health.md)                            |
| B9  | Mail coverage and ingest health                                        | 1     | M    | A11        | Census separates forwarded arrivals by local day. Live checks open           |
| C1  | Typed `signals` store                                                  | 2     | L    | —          | anniversary reader bridge and operator admission in review                   |
| C2  | Email taxonomy v2 and extractors                                       | 2     | L    | A11, C1    | Checks sign-in claims for affirmative evidence before Security intake.       |
| C3  | Close obligations by evidence                                          | 2     | M    | C1, C2     | One or more verified replies retire a matching mail prompt.                  |
| C4  | People cleanup                                                         | 1     | M    | —          | Only a unique owner contact can identify self or anchor an anniversary.      |
| C5  | Rebuild occasions                                                      | 1     | M    | C4         | Rejects impossible source dates and preserves yearless leap birthdays.       |
| C6  | Household model and who-an-event-is-for                                | 2     | L    | B2         | Selected household school sources and attribution in Settings                |
| C7  | Time-off and coverage model                                            | 2     | M    | C6         | Sunday and morning care reconcile time away, rota and caregiver coverage     |
| C8  | Relationship cadence                                                   | 4     | M    | C4         | in review (mail, confirmed meetings, owner-reported texts)                   |
| D1  | Moment framework v2 (scoring, horizons, lead policy)                   | 3     | M    | C1, C2     | Partial. Staged conflicts, Calendar changes within 24h and qualified leads.  |
| D2  | 14-day change detection and change digest                              | 3     | M    | D1         | [operator opt-in](d2-calendar-change-digest.md)                              |
| D3  | Conflict proposals                                                     | 3     | L    | C6, D1     | Household conflict review, timed trip estimates and approved handoffs        |
| D4  | Leave-by with live traffic                                             | 3     | M    | B5, D1     | [Push checks the saved Chat target and departure cutoff.](d4-leave-times.md) |
| D5  | Weather impact on outdoor events                                       | 3     | M    | B6, D1     | Evening and ranked morning weather source checks in review                   |
| D6  | Occasions and gifts                                                    | 3     | M    | C5, D1     | in review (birthday logistics, gift idea and thank-you merged)               |
| D7  | Money: bills, renewals, unusual charges                                | 3     | M    | C2, C3     | Synthetic delivery; separate bill due-day stack reminder in review           |
| D8  | School: early dismissal, closures, breaks, forms                       | 3     | M    | C2, C6, C7 | Explicit Sunday and daily pickup, school forms and care gaps                 |
| D9  | Home and car: deliveries, maintenance                                  | 3     | S    | C2         | rescheduled delivery and local Sunday maintenance review                     |
| D10 | Weekly reconnect suggestions                                           | 4     | S    | C8         | in review (weekly delivery and saved owner decisions)                        |
| D11 | Personal news digest                                                   | 4     | M    | B7         | scheduled section in review, story feedback separate                         |
| D12 | Sleep-aware delivery                                                   | 4     | M    | B8 / G2    | Sleep holds cover repeated clock times. Phone observation remains open.      |
| D13 | Proposed situation packs                                               | 5     | M    | C7         | in review (birthday pack and trip reschedule)                                |
| D14 | Grounded dream anticipations become moments                            | 5     | S    | D1         | in review (shared invoice and owner-promise admission)                       |
| E1  | Morning stack on wake                                                  | 3     | M    | D1         | Mail, personal updates and plans. [Wake](g2-derived-health.md)               |
| E2  | Evening look-ahead as a code job                                       | 3     | M    | D1         | Default 19:30 cutover and verified next-day findings in review               |
| E3  | Weekly review and monthly renewals                                     | 5     | S    | E1         | Sunday highlights put urgent changes first and limit routine rows.           |
| E4  | Card actions                                                           | 3     | M    | —          | Checks visible card titles and enabled actions in web and iOS fixtures.      |
| E5  | Proactive settings and Noticing health card on iOS                     | 3     | M    | H4         | iPhone quiet hours and daily alert limit, with routine Pulse kinds in review |
| E6  | Internal notices out of the owner's chats                              | 3     | S    | A4         | in progress (Activity diagnostics and Calendar owner notices)                |
| E7  | Per-person and per-day views                                           | 4     | M    | C6         | Person agenda, confirmed occasions and iPhone Today view                     |
| E8  | Actionable push notifications                                          | 4     | M    | E4         | Saved follow-up Open and Done. Physical notification testing remains open.   |
| E9  | More shows only meaningful automations                                 | 3     | S    | A10        | in review (native Automations list)                                          |
| F1  | Tools: `memory.forget`, `contacts.update`, `occasions.update`/`delete` | 2     | M    | —          | in review (owner-confirmed People and saved-note corrections)                |
| F2  | Routing: topic watches, digests, cancel and delete paths               | 2     | M    | —          | Quoted watch names cancel only the exact saved watch.                        |
| F3  | Reply integrity                                                        | 2     | M    | A4         | open                                                                         |
| F4  | Dictated email bodies stay verbatim                                    | 2     | S    | —          | Dictated text and approval of wording changes                                |
| F5  | Follow-up context and spoken register                                  | 5     | M    | A15        | Follow-up context and spoken source availability                             |
| F6  | Model evaluation for proactive jobs                                    | 4     | M    | H1         | Offline role evaluations verified, live model comparison pending             |
| F7  | Relative dates in every calendar and mail path                         | 2     | S    | —          | done (holiday dates and school searches on both stores)                      |
| G1  | Sensitive-topic filter                                                 | 4     | M    | —          | in review · cross-topic owner answers and scheduled briefings                |
| G2  | Health data minimization                                               | 4     | M    | —          | [Health preview clears on background](g2-derived-health.md)                  |
| G3  | Permissions live in policy, not memory                                 | 5     | S    | —          | Review named job emails and reject explicit multi-job controls.              |
| G4  | Household consent and visibility                                       | 5     | S    | B2         | [Calendar](g4-household-consent.md) and [Mail](g4-household-mail.md) consent |
| H1  | Golden-signal benchmark harness                                        | 3     | L    | —          | 28 scenarios measured on both disposable stores                              |
| H2  | Weekly missed-signal audit                                             | 5     | M    | H1         | Weekly audit and ranked miss stages. Authorized operating week remains open  |
| H3  | Proactive telemetry                                                    | 5     | M    | —          | 20% · Activity counts prior Calendar leads in Morning holds.                 |
| H4  | Daily canary                                                           | 0     | S    | —          | in review (25% alert and overall iPhone health status)                       |

The A11 and B9 mail health reports count arrivals and extractions through the observation time. An eligible message older than six hours still counts as pending if its extraction finished later. A recent completion of an older arrival counts toward the 24-hour extraction total. Only eligible arrivals in that window can establish processing for the new mail. A completion at arrival time counts. A completion dated before a recent eligible arrival makes the 24-hour processing status unavailable. Noticing warns when processing evidence is unavailable and Google is enabled.

B9 counts a readable arrival as scored when its saved checkpoint confirms a prepared model or deterministic result. Noticing warns when scores cannot be confirmed, including fallback results and missing evidence. The iPhone’s seven-day “Available to the assistant” total still includes readable mail with unconfirmed scores. Counts combine mailboxes. They cannot establish whether every eligible forwarded message arrived or whether the owner’s separate Gmail connection synced successfully.

C3 uses the connected owner's existing Gmail read access to revisit up to four actionable threads from the past seven days after Inbox sync. Once a scan completes, unchanged mailboxes wait 15 minutes before another scan. One or more substantive Sent replies to the same original request can retire an unconfirmed prompt and its pending or deferred Pulse suggestion. Every later message must independently qualify as a direct answer with a distinct message ID. A newer incoming request keeps the prompt open. A read, an archive, a draft or an automatic response leaves it alone. Explicit owner decisions, accepted tasks, dated requests and security or billing workflows stay separate. Firestore rechecks the current message, privacy generation and mailbox lease before saving. The check retains no Sent body, changes no Gmail labels and sends nothing.

The daily briefing previews up to two priority counts. Its saved commitment rows show the recorded due time or last update. Booking and payment suggestions use calendar dates that remain meaningful when reopened. The plain-text briefing keeps each top card with its next step and source.

Morning can surface a short-notice RSVP three days before its deadline, even within the first 48 hours. A saved email response is offered only while its invitation, mailbox and reply window remain valid. Without a verified response channel the reminder links to the original invitation for instructions. Weekly reconnects rank due contacts using saved closeness, overdue days and the evidence for each contact. Scheduled RSS uses verified feed freshness within the existing interest and preference order. Saved searches keep their separate rules.

When Morning verifies two accepted Calendar commitments overlap, it can save an advance card up to 14 days out and a separate card on the day. Both ask the owner to review the invitations. The agenda still covers 36 hours. Private entries stay labeled Busy.

Pulse checks the latest email thread before surfacing a message. Routine mail can appear quietly in Chat without a Review email or Later question. An important direct request from a known contact can still trigger one alert. The morning briefing leaves earlier Pulse mail questions on the original card.

When ranked Pulse saves a card, Activity shows why the other ranked candidates waited. A Calendar move uses the closer known upcoming time from its previous and replacement slots when ranking competing updates.

Activity shows candidate counts for scheduled Morning Stack briefings separately from Pulse. It records which kinds were considered, which hit the briefing limit and which fell below the ranking threshold. Saved briefings retain these counts for retries.

G2 lets the owner check a daily summary on the phone without sending it. The Debug sharing preview still uses fictional data and checks the saved aggregate on a fresh read.

The six Calendar and Health simulator journeys share one 14-minute window with the fixture build and result checks. Cold and reused builds allow the same test duration within that limit.

B8 adds separate opt-in background sleep checks and a protected on-device morning count. With both refresh options enabled, a time zone change restarts the count and replaces an unfinished sleep check from the previous zone. iOS controls delivery. Real-day coverage requires observation.

B3 shows the last confirmed background sync under iPhone calendars. The phone records a receipt only after an exact server readback for the same account, publisher, generation and capture. Manual sync cannot create this receipt.

B3 accepts only a newer capture for a new background upload. If confirmation is interrupted, the next sync checks the pending capture in its usual server read before replacing the snapshot. It recovers the receipt only for an exact match that was complete and current when received. A later manual upload cannot count as background work, even at the same timestamp. The recovered receipt does not establish current freshness. This change requires a new iOS build.

G3 filters explicit English job application grants from nightly conversation facts before embedding. This includes direct grants such as “The assistant may submit job applications.” An unrelated restriction in another sentence cannot hide a grant. Previously prepared output is checked again on retry. Job preferences and requests for review remain eligible. Existing saved notes still require owner review and a removal receipt.

G3 requires separate approval for Gmail sends that explicitly identify a job application in English, even with a saved recipient rule or an active autonomy grant. An email explicitly applying for several positions must be split before approval. The check compares named positions across the subject and body, including separate application sentences, common seniority abbreviations and titles after “role of” or “position of”. The dispatcher checks the prepared message and rechecks edited or previously approved wording before sending. Browser plans reject explicit bulk application controls, including numbered selections and open positions. Ambiguous wording and generic controls cannot establish which posting an action covers. A policy change does not remove a saved note.

Activity and Costs count a Morning Calendar card only when the saved briefing places it inside the ranked list. The card must have a unique event key, a Calendar category and a visible title. Unrelated cards after the list cannot increase delivery counts or share the briefing’s publishing cost. A duplicate briefing envelope leaves the ranked list unverified.

H3 counts the same saved Calendar conflict in Firestore Activity and Costs even when the original card predates ratings. Hidden notices and duplicate cards remain excluded. A saved notice alone proves neither feedback nor a charge.

H3 includes saved catch-up cards with a Review target in Firestore Activity push results. The exact owner, conversation and saved message must match the push record for that recovery. Missing or contradictory evidence stays unknown. Provider acceptance does not confirm display. For watchdog alerts, Activity matches the generic Chat push to the saved outage by owner and incident key. The alert has no Review action. Repeated attempts count once per incident.

New watchdog notices keep the full warning visible above a feedback card. Each saved incident can receive one current usefulness vote on either store. Firestore web Chat also records one independent dismissal. These actions leave the incident and its phone delivery unchanged. Older text-only warnings have no feedback controls.

H3 counts a saved Firestore watchdog alert, catch-up or monthly renewal digest only when any explicit message ID on the receipt matches the publication. A conflicting ID leaves the occurrence in Activity as record-only. Receipts without that field still use the original publication lookup.

H3 records Calendar reconnect decisions at the Firestore Notifications write. Activity counts each expired connection once over 24 hours. A saved notice takes precedence over a repeat check. Separate holds explain duplicate notices and connections that changed before the write. The counts require a verified scheduled task and agreement with visible Chat receipts. Older health checks without decision records cannot establish a hold.

H3 counts one visible Calendar reconnect notice per affected connection in the last 24 hours. Firestore verifies the original message in the owner’s Notifications chat, its channel pointer and the scheduled health check that saved it. Copies and hidden messages do not count. Activity and Costs count the same saved Chat notice. New notices can show zero model cost for publishing when a completed health check records that it made no model call for that exact message and the task ledger is empty. Older notices and conflicting evidence stay unpriced. Provider and phone delivery costs are outside this measure. If the Calendar notice read exceeds its limit, Costs flags that gap and keeps the other available groups. Newly saved Calendar notices offer optional feedback in web Notifications. Activity counts a usefulness vote and a dismissal separately after verifying the original notice and completed health check. Dismissing the card leaves reconnect instructions visible. A vote never changes the connection or Pulse ranking. Local vehicle cards also support usefulness votes and dismissal.

H3 counts one prior Calendar alert when it accounts for every eligible copy of a Morning appointment. A changed venue can still earn a fresh highlight. The original appointment remains in the agenda. The saved count also covers an alert published while the briefing was being composed. Weather substitutions do not count as previous alerts.

H3 separates prior receipts from changes in eligibility at publication. Each previously reported occurrence counts once across repeated checks of due commitments, shipments, bills, school deadlines, gift ideas, thank-yous, advance shipping, conflicts and Calendar changes.

For a standalone Evening weather briefing, Firestore Activity counts each exact saved weather occurrence once. Evening candidate totals include the final distinct eligible rain alerts before the seven-row limit, excluding previously claimed occurrences. Activity checks the visible Chat message and every marked row’s same-message receipt for saved selections. If every selected forecast loses its source or expires at publication, the completed scheduled task records only aggregate holds. Missing input, disabled schedules and previously reported occurrences cannot establish a source change. If only some forecasts expire or lose their source, the next attempt counts those verified holds alongside the remaining alerts. An occurrence claimed by another publication before that retry contributes no hold. The writer can check up to 480 additional occurrence keys with at most 96 returned receipt documents. A truncated group, a larger unchecked selection or a legacy publication without counts leaves candidate reporting unavailable without changing the seven-row limit. Chat supports Useful, Not useful and Dismiss on individually issued rows while the forecast, Calendar access and venue evidence are current. An older delivery receipt without the message ID cannot authorize feedback. Costs shows one amount for the briefing and marks its weather items as shared. Without metering, the briefing cost is unknown.

When more than seven logistics findings compete for the Weekly Review, verified early pickups and uncovered care periods take priority in deadline order. Other time-sensitive care follows before deferrable findings. Dedicated school break leads and reminders keep their existing independent delivery rules.

Evening ranks tomorrow’s verified early pickups and rain impacts together. The first seven ranked findings determine which rain impacts fit. All verified pickups, uncovered care gaps and separate school deadlines stay visible even on crowded days. Only published rain events receive a weather receipt.

Outage recovery ranks previously unreported Calendar changes, confirmed booking changes and important mail together before selecting up to six findings. An approved departure retains its own 60-second delivery window. At the three-day renewal lead, a verified increase with comparable prices effective on the renewal date takes priority over other eligible renewals. Unspecified or unrelated effective dates confer no priority.

For combined Evening Look-ahead on Firestore, Activity counts verified candidates by kind and explains section limits and sources that changed before saving. It shows one verified evaluation per evening, including a hold that left no briefing to save.

In Firestore, the original Morning Briefing in web Chat accepts a usefulness vote for each verified household driving handoff and birthday gift plan. Activity counts these votes separately from dismissals. A changed plan, withdrawn access or missing publication proof leaves the rating unverified. A vote does not approve a suggestion or change a household plan.

In a scheduled Firestore Morning Briefing, Activity counts a new handoff or gift plan when the suggestion and message are saved together. Reusing an existing suggestion adds no new production count. Activity and Costs count each verified handoff and gift plan once under its own kind. Each shares the original Morning Briefing’s publishing cost. The birthday idea and the proposal to make a gift plan are distinct. The voting deadline can pass without erasing a delivery. A copied alert identifier alone cannot establish one.

In Firestore Activity, email watch suggestions have their own counts for saved proposals, verified Chat deliveries, explicit dismissals and usefulness. On the original visible Chat proposal, the owner can choose **Useful** or **Not useful** after delivery is confirmed. Only the latest verified vote counts. A rating leaves the suggestion decision unchanged. Accepting, dismissing or snoozing a proposal never supplies a vote. Unverified ratings appear separately. Model costs use the original composing task when its ledger supports the amount.

Watch Activity counts one push outcome per email or website match, independently of Chat delivery and phone holds. The newer sender-only Gmail notices also open their exact saved Chat rows. A generic, unavailable or ambiguous receipt remains unknown. Apple Push acknowledgment verifies provider acceptance. Stopped-watch notices and suggestions have separate evidence.

Activity and Costs also show the average publishing job cost per covered card by kind. Each row counts a complete job once and divides its model cost by the number of verified cards of that kind it published. A job costing $0.003 that published two bills and a Calendar card contributes $0.0015 per bill and $0.003 per Calendar card. These averages overlap. The job total remains $0.003. The report separates provider-reported and estimated amounts, shows how many saved cards are covered and excludes incomplete jobs from the average.

H3 requires a single Morning Briefing card to establish that publication used no model. If duplicate briefing cards make that evidence ambiguous, the total stays unknown and recorded charges remain partial. The shared Calendar rows cannot inherit a zero cost.

H3 shows how many saved cards of each kind have a verified publishing cost. A completed scheduled Pulse or life awareness review can establish $0 for one card when the saved decision and its sole Chat message agree and there are no calls, reservations or costs. A charge shared across a job stays with the job. For direct Firestore Pulse alerts, Activity and Costs verify the original message in the owner’s Chat, the exact delivery time and the matching card. A copy cannot replace a hidden or missing original. Imported alerts with random receipt IDs and no message link retain their historical Chat lookup. That lookup alone cannot establish a publishing cost.

Activity and Costs count the same card once when the delivery record and the scheduled publication agree on its occurrence and kind. Each input still has a 500-row limit, and the combined view supports up to 500 distinct occurrences. Activity counts the review itself as a delivery. Costs prices the review separately from its cards. If a count exceeds its limit or two records disagree on the kind, other independently verified Activity panels remain available.

H3 records an explicit **Dismiss card** in web Chat for supported, visible Firestore cards with rating controls. The first dismissal collapses that card on reopen. The dismissal notice and its control share a card background in light and dark themes. **Show card** reveals its actions again without clearing the saved disposition. Dismissing does not resolve a task, cancel a reminder, send a reply or change a rating. Activity shows distinct dismissed cards in the same 24-hour delivery cohort. An invalid receipt makes that count unavailable. The receipt shares its rating binding's retention and erasure lifecycle.

Activity and Costs show how many saved scheduled cards of each kind came from a completed publication that made no model calls. Those cards remain in the shared count. No billed job is split across cards, and a zero-dollar invoice alone cannot establish that no call was made. Conflicting records for the same publication or cost event leave the amount unknown. This evidence covers publishing only.

People lets the owner mark an individual Reconnect suggestion Useful or Not useful and dismiss it for the current week. Dismissal leaves future weeks and the contact cadence unchanged. For the saved batch in the last 24 hours, Firestore Activity counts the latest explicit votes and dismissals separately from Accept, Snooze and Never. If the supporting sources are no longer visible, feedback totals are unavailable.

For a saved Sunday Reconnect batch, Activity shows zero model cost only when the current owner can still see the suggestions and the completed schedule, original batch proof and model ledger agree. Earlier processing is separate. Missing, historical or inconsistent cost evidence leaves the amount unavailable without changing the recorded suggestion counts.

Activity includes independently checked leave-by alerts in Firestore Pulse candidates. It counts each confirmed route decision once across retries, with a saved notice taking precedence over a hold for disabled alerts, daily limits or minimum spacing. A separate, bounded record stores only opaque keys, outcomes, timing and the privacy generation. Incomplete evidence makes these counts unavailable without hiding scheduled Pulse results. These decisions do not establish phone receipt.

For newly completed ranked Morning checks on Firestore, Activity separates the six-reminder birthday limit from the overall seven-card limit. An already acknowledged wish is excluded. When the publisher rejects a stale briefing, Activity counts each candidate that lost eligibility once, even if the briefing is rebuilt or stays quiet. This covers bills, shipments, commitments, calendar changes and conflicts, school reminders, weather, birthdays, gift ideas, thank-yous and RSVPs. A change in rank alone does not count as an eligibility loss. Calendar display rows and calendar-only birthdays are excluded from this measure. Only the counts by kind and reason are saved in Activity.

New Firestore Morning Briefings support Useful, Not useful and Dismiss on ordinary birthday shipping, preparation and wish rows in web Chat. A ship-day reminder and a preparation reminder for the same birthday have separate feedback. Activity checks the saved row, the matching reminder receipt and the confirmed birthday before including feedback. A vote cannot change the delivery schedule.

For these ordinary rows, Activity and Costs check the same issued reminder against the visible Morning Briefing and its saved source. This also covers advance shipping and gift orders with a saved revision of the row text. Earlier advance and order rows without that revision retain their existing feedback behavior and do not contribute a delivery estimate. Each verified row shares its parent briefing's publishing cost. Rating or dismissing it does not create a second delivery or charge.

New Firestore Weekly Reviews support Useful, Not useful and Dismiss on the Holiday shipping row in web Chat. The saved holiday and cutoff pair, publication receipt and original Calendar selections must still agree. Activity reports votes and dismissals separately.

New Firestore Weekly Reviews support Useful, Not useful and Dismiss on each birthday shipping row in web Chat. The row must match its original shipping receipt, current confirmed birthday and contact, visible message and enabled Weekly Review schedule. Activity counts each verified row once. A dismissal can coexist with an earlier vote.

H3 counts candidates for verified Firestore catch-up digests. Held items include previously reported changes, Calendar matches, repeat mail threads and items beyond the six-item limit. Only the saved attempt contributes. A visible digest with only previously reported items records the holds and zero new items. A genuinely empty gap or a digest without valid counts adds no candidate evidence.

H3 reports the latest recorded decision for each monthly renewal digest in Firestore. Produced, saved and held totals cover previously unseen items checked at publication. A separate count shows items skipped because the ledger already recorded them. A repeat-only check can show a positive count with no new delivery. Missing or older evidence leaves this count unavailable. Activity separates saved items from holds for changed sources, lost permission, the daily limit, or minimum spacing. Saved totals require a matching message, delivery ledger and ordered item revisions. A saved item does not establish phone delivery or usefulness.

Activity counts each verified monthly renewal or price-change card separately from its digest. Each card needs the original ordered publication, its private binding, current schedule consent and a live mail source. Withdrawing one source removes only that card from the current breakdown. Costs counts the publishing job once across those cards. A missing cost record cannot establish a zero cost.

New grouped Firestore “Reply sent” cards support Useful, Not useful and Dismiss. A vote and a dismissal can coexist. They count once for the visible group and require its original delivery receipt and a current privacy check. Older cards and individual obligations receive no retroactive feedback credit.

H3 also reports how many booking, cancellation and payment suggestions a scheduled Morning Briefing created. A new suggestion that loses eligibility before publication counts once as held, even after a retry. Existing suggestions and household handoffs do not contribute. The counts stay separate from the seven ranked slots. Activity records totals by kind without adding proposal text or identifiers. Older briefings without this evidence have no candidate totals.

On Firestore, Activity counts saved booking, cancellation and payment suggestions in the last 24 hours by their Morning Briefing publication. A dismissal counts once when its decision belongs to the saved suggestion and falls between publication and expiry, before the report cutoff. Web Chat lets the owner mark a suggestion **Useful** or **Not useful** on its original visible Morning Briefing. Activity counts the latest explicit rating per suggestion. Accept, Dismiss and Snooze leave the rating unchanged. Unverified dismissal and rating counts appear separately. A suggestion without a vote contributes to neither rating total.

H3 counts completed email work by reply group in Activity. A reply that closes two obligations produces one group. Disabling the notice still resolves the obligations and records one hold. An incomplete group leaves totals unavailable while the delivery and cost receipts remain independent.

On Firestore, a Morning alert shares the publishing cost of its exact briefing only when the saved occurrence and independent delivery evidence agree. This includes shipments in Other deliveries today, RSVP and school reminders, and Calendar changes. A missing or mismatched receipt leaves that alert’s share unknown without invalidating its siblings. A revised deadline is a separate occurrence. A verified publishing job with no model call can cover the card. The shared amount stays with the briefing, and the cost record alone never creates a delivery.

On Firestore, Activity and Costs verify Morning shipment and school form cards against the saved message and the matching delivery receipt. This includes cards in briefing sections and separate shipment cards below the ranked stack. A visible copy cannot stand in for a hidden original. A shipment can be admitted before its message is saved. The briefing retains the shared publishing cost.

For ranked Morning shipments, school form deadlines and invitations on Firestore, votes and dismissals require the matching saved delivery receipt. A missing or mismatched receipt disables feedback for that card and excludes its feedback from Activity and ranking preferences. Restoring the matching receipt makes its existing feedback visible again. Other cards retain their independent controls.

New ranked Morning reminders to order a gift or ship it in three days can also be rated and dismissed. Firestore checks the saved delivery, displayed text and current birthday source before using the feedback. Gift orders also require the original gift preference to remain valid. Removing a confirmation or changing the source excludes its feedback from Activity and ranking preferences.

On Firestore, the seven-card Morning Stack limit applies to ranked cards. Newly saved briefings can offer feedback on rows in longer sections. The web and iPhone clients accept up to 28 embedded feedback targets across the briefing. Sections with seven or fewer rows keep their existing controls first. Longer sections use the remaining slots in publication order. Duplicate row IDs and rows without matching evidence use no slots. Separate shipment cards retain their own controls.

H3 also counts commitments in the ordinary Morning list on Firestore. A new saved row must match its original scheduled briefing, current source access and private publication proof. A copied message, a changed row or a hidden source cannot establish a delivery. Activity counts each due occurrence once across retries and feedback. Costs associates it with the publishing job. Saving the row leaves the separate Pulse alert available. Older rows without proof remain unverified.

H3 Activity verifies ranked Morning Briefing weather, commitment and invoice deliveries from the saved card and its occurrence evidence. Firestore Activity and Costs use the same delivery checks. A repeated ranked card ID or a commitment whose displayed deadline disagrees with its saved action cannot establish a delivery. Other verified items in the same briefing still count. On Firestore, ranked birthday reminders, school pickup changes and care plans count as delivered when their receipts name the exact saved briefing. RSVP reminders and new school-form notices use the exact saved occurrence, including RSVP and school forms in briefing sections and next-day school forms in Evening Look-ahead. Activity counts a weather occurrence when its receipt matches the exact saved Evening Look-ahead section. Those weather occurrences share the whole briefing’s model cost. A card without the required receipt remains record-only. The briefing retains its publication cost. Costs also verifies saved curiosity questions against their scheduled task and records a no-model run only when the saved witness and usage ledger agree.

Activity reports Apple Push acknowledgments, terminal skips or failures, and unknown outcomes by kind for saved scheduled Pulse cards with exact push targets. A settled outbox leg must match the owner, task, conversation and saved message. Multiple devices count once. Initial alert holds, in-app delivery and model spend have their own evidence. Device display remains unverified.

On Firestore, Costs links an Evening school deadline to the same occurrence as Activity only when the saved message, scheduled task and delivery receipt agree. Duplicate cards and receipts from another publication do not qualify. Each verified deadline shares its briefing’s publishing cost.

Activity also counts one push outcome per saved Morning Briefing, including briefings whose alert opens a shipment card. Older, absent or ambiguous outbox receipts remain unknown. The combined Evening Look-ahead stays in Chat.

On Firestore, Activity verifies birthday shipping, holiday shipping and on-call rows against receipts saved with the Weekly Review. Each row shares the cost of the whole review. Activity shows holiday shipping counts only for a verified review that recorded one eligible holiday and carrier cutoff pair. Without both the publisher’s count and the saved row receipt, the count stays unavailable. Edited, hidden, copied and older unbound rows cannot establish a verified delivery.

Weekly Review in web Chat also accepts feedback on individual standalone on-call shifts published on Firestore. Reopening a vote or dismissal requires the saved shift and receipt, a completed review, an enabled schedule and unchanged rota access. The short preview window applies at publication. Later feedback checks current access. Rows with additional care details remain outside this control.

The signed-in Firestore owner can also see counts of verified paycheck and unusual-charge notices saved in the last 24 hours for the current grant. The counts exclude prior grants and disappear when permission is withdrawn. Activity displays incomplete or unavailable evidence separately and omits amounts and transaction details.

For the local Firestore vehicle-service preview, Activity shows how many distinct Sunday maintenance reminders were eligible, saved, and held because logistics and renewals used the remaining Weekly Review slots. Previously reported cycles and withdrawn or ambiguous sources do not count. The optional count requires a completed review and matching receipts. When no slots remain it also requires the saved weekly decision. If the history exceeds 100 signals or an extra lookup fails, the review can still publish without counts. In the Firestore preview, owners can rate or dismiss each saved maintenance card independently. Dismissing the card leaves its booking link intact and does not contact the dealer. Feedback requires the original conversation, saved card, matching receipt and current dealer mail for that service cycle. If a source is withdrawn, Activity excludes that card’s feedback while retaining feedback for other verified cards. The preview remains disabled outside development and tests.

Activity counts a saved Weekly Review vehicle-maintenance card and a saved Evening travel conflict under their own kinds when the exact publication receipts match. Costs links each card to its parent review or look-ahead and shows shared publishing cost evidence.

Activity counts booking, booking cancellation and payment reminder suggestions when their saved Firestore suggestion identifies the exact visible Morning Briefing. Each suggestion shares the briefing's recorded publishing cost. Dismissing a suggestion preserves its verified delivery.

When clocks move back, an overnight sleep hold starts at the first occurrence of bedtime or wind-down and lasts until the last occurrence of the wake cutoff. Both the original ambient notification and its send-time retry respect the hold. Urgent interruptions remain eligible.

On Firestore, Activity groups new reminder holds under Scheduled reminders when the ambient policy checked the exact saved occurrence. The in-app reminder remains visible when quiet hours, the sleep window or the daily alert limit hold the phone alert. Older evaluations without that link stay in the unlinked count.

The reminder push results show one outcome per saved reminder. Exact settled push receipts can confirm Apple Push acknowledgment, a send-time sleep-window skip, or another final skip or failure. Missing, ambiguous and legacy receipts without the saved reminder link remain unknown. Initial policy holds keep their own count.

For generated email cards, Activity distinguishes creation in Cards from the saved Chat notice and explicit dismissal. Current observer receipts identify the daily work limit and model-budget holds. Pending or ambiguous work has no settled outcome. Older cards without the original observer and first-revision evidence do not count.

New Firestore curiosity questions can be rated and dismissed in Chat. The saved suggestion prevents the same question from being asked twice. Its internal status never counts as the owner dismissing the question. Activity reports explicit feedback on the original visible question separately from Pulse ranking. Dismissing a question does not answer it or change a memory.

In Chat, the owner can mark a saved email card **Useful** or **Not useful** while its verified Chat notice and source are available. A changed vote replaces the previous choice. Dismissal is independent. Activity counts the last verified vote on each original notice in its 24-hour window, even after dismissal. A revised card cannot change the original vote. The private rating follows the notice through retention and erasure.

Costs reads the model ledger for the original generated email card even when its Chat notice was held or failed. It attributes only the reservations recorded on the first immutable revision. Follow-up edits and older cards without original accounting evidence add no attributable charge. Unsettled attempts remain unknown.

On Firestore, Activity counts a saved application confirmation result when its Chat message, originating task and authenticated confirmation source still match. Costs uses the originating task’s recorded model ledger and reports unknown when evidence is missing. The result status describes the tracked update attempt.

Activity and Costs count standalone school-break care leads and day-before reminders when their owner-scoped receipts match the visible saved briefing and delivery time. Weekly Review entries count through the review itself. Costs shows unknown when there is no verified publishing cost. A missing or oversized group is reported separately so the other groups can still be shown.

Ranked Calendar birthdays count from the exact scheduled briefing when their saved Calendar source matches the card ID. Their model cost is shared with the briefing.

With disposable test stores, `pnpm test:f2` runs the owner Chat regression suite for reminders, Calendar history, household lookups, watches, digests and saved changes. Use the PostgreSQL test environment for one run and add the Firestore emulator for the other. When privacy filtering removes an entire reminder reply, Chat can confirm the action without repeating the title only for a matching successful operation in the current task.

For Weekly Reviews on Firestore, Activity shows eligible renewals after withdrawal and prior delivery checks. Sunday has a separate seven-item renewal section. A Monday catch-up before 09:00 local shares seven slots with logistics. The saved review records the remaining capacity, including when all slots went to logistics. Counts require matching receipts for every saved renewal and the original review decision for a catch-up with shared capacity. A missing count does not establish zero activity.

Activity counts new Firestore Weekly Reviews, three-day renewal briefings, and individual renewal reminders. Each reminder needs a receipt that names the exact saved notice. Costs keeps the publication and its reminders separate and verifies no model dispatch against the task ledger. Older weekly notices without the publication evidence are outside these totals.

With household preview enabled, Settings can compare tomorrow’s busy times on demand. It needs a current caregiver coverage grant and the owner’s Work free/busy selection. It reads the two calendars when the owner opens the link. A busy interval does not identify who can help.

H2 keeps a school form unresolved when equally recent source observations disagree on the revision or source message. Identical copies count once. A newer unambiguous observation can resolve the conflict.

H2 checks each scheduled observation against the enrolled cadence before attributing a missed signal. Incomplete, duplicate or off-schedule evidence remains unresolved. When Calendar records a post-save check, it must confirm the exact notice before the event starts to establish on-time delivery. Older Calendar records without that check still use the verified notice timestamp.

A10 verifies that a saved Morning briefing has one matching message for its task. Recovery stops for review if an older copy and a canonical copy both exist.

On Firestore, Activity counts school closure leads only when the visible scheduled card still matches its saved binding and delivery receipt. A successful scheduler run alone earns no delivery credit.

Activity counts a verified two-week school care notice and three-day reminder as separate briefings. The cost panels in Activity and Costs count their shared publishing job once. Each closure and coverage gap needs its own delivery receipt. New Firestore jobs can show zero publishing cost when the saved evidence confirms no model dispatch. An unfinished job, missing evidence or a conflicting model record leaves the cost unknown.

D7 supports a local field check with `pnpm exec tsx packages/application/scripts/ofx-gateway.ts diagnose FILE`. It prints only a status and missing field names. A positive result establishes field presence alone. Payroll admission still requires the verified source and owner selection.

Household driving excludes private appointments when showing choices and when rechecking an approved plan. A saved destination does not override a later privacy change.

On iPhone, older unconfirmed mail alerts keep the source visible and put the optional review or draft task in the message menu. Long-press the alert and choose **Email options**. This leaves confirmed requests, security checks, receipts and deadlines visible. Opening the options does not accept or dismiss a task.

Catch-up skips ordinary mail that is already resolved or superseded. Before saving, it rechecks the selected messages and their delivery history. If a reply arrived during composition, the assistant can rebuild the digest once. A verified owner reply can also retire one matching pending or snoozed mail suggestion imported under a different ID. Ambiguous matches and accepted tasks stay unchanged. Opening an email alone does not establish a reply.

The daily briefing can show four highlights on iPhone and web when there is a curated email or personal update. A saved email leads with its subject and sender. Commitments, watches, goals and personal news can appear before a second routine appointment. The Sunday review shows up to three highlights. Neither card advertises hidden items. A departure instruction stays ahead of routine updates. The briefing picks commitments due today or tomorrow in the owner’s time zone before older records can fill the five available places. A past date describes the saved deadline and leaves completion status open.

Sunday highlights show the date once for same-day conflicts and care gaps. Overnight intervals keep both dates. Early pickups and week-long early dismissals take priority over routine updates. The full review retains the original times and instructions.

Select the briefing heading to open the saved list, news sources, actions and feedback. Recognized suggestion formats separate the subject, date, sender when available and proposed action. Booking suggestions show the saved local date and time on a separate line. A cancelled booking asks whether to remove the event from the calendar. The original task and reminder lead time stay unchanged. A small warning icon marks partial Calendar coverage. Specific issues, including uncertain care arrangements, stay visible as text. Dedicated calendar agendas keep their existing layout.

On iPhone, once the existing feedback request confirms a dismissal, the matching highlight stays hidden for that saved revision in the current session. A fresh launch may still show it until the app reads the saved feedback. Opening the transcript does not fetch feedback separately for every historical highlight.

E1 lets the first iPhone foreground event at or after 04:00 in the owner's time zone reach the wake scheduler even if a previous open occurred within 30 minutes before 04:00. On a returning iPhone, the app reports an authenticated foreground open without waiting for the dashboard. First-time setup still waits for the notification permission decision. Rapid opens in the same window remain throttled, and a failed report waits for another open. Only the server can claim the enabled daily briefing, and its normal scheduled fallback remains unchanged.

D4 tests the travel conflict at the inclusive morning cutoff with a separate recorded foreground open. The scheduled fallback stays at its configured time. An earlier foreground event must actually occur to claim that delivery.

For an accepted invitation, a complete two-message Gmail read can identify the invitation and the owner’s sent reply together. It shows an unambiguous organizer-supplied time and place when present. The assistant checks Calendar separately. Creating a personal event requires an explicit request and approval.

F6 compares completed local evaluation directories with `pnpm exec tsx scripts/compare-model-evaluations.ts RUN_DIRECTORY [RUN_DIRECTORY ...]`. The report labels scripted comparisons as simulations. Use `--require-openrouter` to exclude them. Every attempt must use the same provider. Live execution and billing require independent verification.

A Weekly Review recovered on the local shipping deadline suppresses a second Morning copy only when the exact saved item and owner receipt match. A Sunday preview preserves the separate ship-day reminder.

In the debug-only G2 preview, leaving the screen or switching away clears displayed summaries and sharing controls until the next verified read. Returning during a consent change queues a read after the change settles. A pending withdrawal pauses sample uploads across restarts. The iPhone checks the same operation against the owner, paired publisher, workspace authority and summary category before resuming. The preview remains limited to synthetic data.

A10 verifies the message, matching task receipts and conversation ownership in a single Firestore snapshot. Emulator tests cover a receipt replacement and an insertion between reads.

E8 keeps restored reply-unavailable detail private on the lock screen and expanded Dynamic Island. The extension chooses fixed copy even if an older payload contains free text.

H2 counts a failed shipment notice only when each recorded admission has a matching rollback in the same briefing task and local delivery window. Missing, contradictory or out-of-order evidence stays unresolved. A verified saved retry still establishes delivery.

H2 counts a repeated renewal audit observation once. Equally recent conflicting revisions, orphan rollbacks and receipts from other attempts stay unresolved.

Firestore Activity counts each distinct, eligible calendar overlap in the Weekly Review before the shared weekly limit. It checks the saved review decision and the original receipt for each selected conflict, including its position and displayed details. A full week of higher-priority items can leave every conflict held. Missing or conflicting evidence leaves the count unavailable. Costs links each saved conflict to the same review job. The briefing preview stays unchanged. For a verified conflict, expand the saved week to give feedback on that row. Activity counts explicit votes separately from dismissals. The original connected Calendar selection must still be current. The saved vote does not authorize Calendar changes.

H3 includes Weekly Review school changes and care gaps with saved, visible rows and source-bound delivery receipts. Hidden rows and copies cannot increase Activity counts.

G2 restricts restored Live Activity labels and details to known status copy and bounded step counts. It preserves the pending approval indicator.

D1 gives the next Morning thank-you slot to the confirmed People-note arrival closest to expiry. The following morning can still surface the newer eligible note.

G2 keeps Calendar provider errors out of agenda, booking reconciliation and Pulse logs. The regression supplies a synthetic provider failure and verifies the saved briefing, presentation inputs and diagnostics.

G2 uses a generic title for Calendar conflict pushes, including retries from previously saved outbox rows. The delivery cutoff remains in force.

F6 checks the run, model, case and repeat for each evaluation reservation. The terminal marker binds the exact results file to that run. Older evidence without those fields cannot qualify for a verified comparison.

A1 resumes bounded Firestore cleanup after a full page of protected holds or dispatches. The next scan continues in timestamp and document order. A protected reservation stays held and each later reservation still needs its own age and identity checks. The index contract checks both timestamp fields and the document ID tie-breaker.

A1 verifies a delayed cost receipt racing estimated settlement and duplicate retries. The emulator retained one corrected cost event and preserved an unrelated hold.

D4 requires the morning travel card, saved publication and watchdog receipt to name the same message. A receipt copied from the earlier travel warning no longer earns delivery credit.
