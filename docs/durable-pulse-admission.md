# Durable proactive pulse admission

Implemented October 3, 2026, in the current checkout. This contract covers the
`pulse.check` producer on PostgreSQL and Firestore. It is not a production
cutover, a shared queue for every proactive producer, or a guarantee that a
phone received a notification.

## Why the transaction changed

The old flow saved a unique moment claim, created an optional suggestion, and
then posted the owner message. A crash or encoding failure between those writes
could leave a claim that permanently suppressed information the owner never saw.
Separate workers considering different candidates could also both pass the same
hourly or daily reads before either saved its claim.

The replacement makes admission a domain command with one commit. The command
checks owner identity, privacy generation, source identity, current preferences,
and pacing, then persists the ledger entry, owner message, and any new inert
suggestion together. An exception rolls the transaction back; a retry can make
the information visible. No provider or phone request runs inside this boundary.

```mermaid
sequenceDiagram
    participant Producer as Pulse producer
    participant Store as Owner-scoped persistence
    participant Phone as Phone notifier
    Producer->>Store: Capture privacy generation
    Producer->>Producer: Read sources and rank useful changes
    Producer->>Store: Admit candidate with observed generation
    Store->>Store: Serialize owner, verify generation and task
    Store->>Store: Check duplicate, current cap and minimum gap
    Store->>Store: Commit moment, message and new proposal
    Store-->>Producer: Durable conversation and message identity
    Producer->>Store: Advance acknowledged calendar observations
    Producer->>Phone: Attempt alert with conversation identity
```

## Results and selection

`PulseRepository.admitNotice` returns `persisted`, `already-said`, `min-gap`, or
`daily-cap`. A persisted result identifies the moment, message, conversation,
and whether a new suggestion was created. A rejected result creates none of
those records. Exceptions represent failed or invalid admission rather than a
successful quiet decision.

The producer ranks candidates deterministically. It skips an already announced
candidate and considers the next one; it stops when a current pacing limit
blocks new information. Cheap preliminary reads avoid unnecessary source work,
but the transaction rechecks the authoritative admission limits. The hourly gap
and rolling 24-hour cap refer to retained pulse messages. The owner's stricter
ambient cap wins over the pulse maximum of six. A legacy Firestore cap of zero
continues to suppress ambient notices; PostgreSQL settings constrain that owner
preference to at least one.

Calendar changes retain their previous baseline until their notice is durable
or the key is already known. A crash after message commit but before snapshot
advancement therefore encounters the old change, recognizes its existing key,
and advances without creating a second message. Unselected changes remain
available for a later eligible run.

## Adapter boundaries

PostgreSQL locks the existing owner row. All pulse candidates for that owner
and the privacy-erasure transaction serialize through that lock. Admission
checks the optional task's owner, prefers an active primary chat, and otherwise
uses the existing shared advisory lock to find or create the Notifications
conversation. It rejects ambiguous or mismatched fallback records. Existing
unique owner/source constraints protect moment and proposal identities.

Firestore uses an installation-scoped owner coordination document, stable
moment/message identities, and a transaction that performs all destination and
proposal reads before any writes. Reading and updating the coordination record
makes different candidate keys contend, rather than only identical keys.
Bounded queries respect the configured cap. The owner-notice adapter exposes
transactional preparation and append helpers so message serialization and
conversation routing remain consistent with ordinary owner notices.

Imported ledger-only moments remain announced for deduplication. The app cannot
prove whether an old message existed or was removed, so it does not fabricate
or resend one. Existing accepted, dismissed, snoozed, or imported suggestions
are preserved; admission includes an actionable suggestion part only when it
creates a new proposal. The new proposal references the committed conversation.
Creating a proposal grants no permission to perform its external action.

## Privacy across an observation

The producer captures an opaque erasure generation **before** reading source
content. Admission checks that same generation while holding its transaction.
An active erasure blocks publication, and a completed erasure invalidates content
read before deletion. Merely checking that erasure is no longer active would
allow an older worker to republish information after deletion completed.

PostgreSQL retains a random generation in existing maintenance metadata while
removing the completed erasure's result marker. Firestore retains its existing
erasure-job generation. These generations contain no erased personal content.
No new schema or database migration is required. This fences pulse message and
proposal publication; it does not claim that every other producer or calendar
snapshot writer now participates in a universal erasure contract.

## Message durability and phone delivery

The message is the durable in-app result. Phone alerting follows commit and
uses the conversation identity; failure cannot undo or erase that result.
Current notifier interfaces return no delivery disposition. A successful
invocation can include intentional quiet suppression, and an accepted APNs
request does not prove presentation on a device. The existing `pinged` field
therefore records successful notifier invocation, not confirmed phone receipt.

A durable phone-delivery outbox, explicit suppressed/deferred/failed states,
cross-producer attention budgets, and device acknowledgements remain follow-up
work. The task wake outbox is an execution mechanism and is not repurposed as
a phone-delivery ledger.

## Validation and sources

The focused PostgreSQL/core/privacy run passed 48 tests across four files.
The isolated local Firestore run passed 43 tests across seven suites, including
14 new admission cases and adjacent owner-notice, privacy, nudge, outbox and
portable-job behavior. These runs exercise same-key retries, different-key
contention, the last cap slot, preference changes, rollback after staged writes,
imported claims, answered proposals, completed/active erasure, and owner/task
boundaries. The integrated review records the complete-suite result separately.

Sources: [shared contract](../packages/persistence/src/pulse.ts),
[selection and integration](../packages/core/src/proactive/pulse.ts),
[PostgreSQL admission](../packages/db/src/pulse-admission-repository.ts),
[PostgreSQL erasure](../packages/db/src/privacy-erasure-repository.ts),
[Firestore admission](../packages/firestore/src/pulse.ts),
[Firestore notice seam](../packages/firestore/src/owner-notices.ts),
[PostgreSQL cases](../packages/db/src/pulse-admission-repository.test.ts),
[Firestore cases](../packages/firestore/src/pulse.test.ts).

## Plan needs review dismissals in Activity

Unfiltered Activity counts dismissed suggestions among Plan needs review notices
delivered in the last 24 hours. A verified link requires the same owner,
occurrence key, conversation, card and attached suggestion. A repeated
delivery or decision contributes at most once. Older moments without a
verifiable Chat attachment are outside the denominator. Activity distinguishes
an empty cohort from a read that failed. Dismissal closes the suggested next
step. Card usefulness and phone delivery are separate signals.

## In-app delivery counts in Activity

Ordinary Activity groups recorded proactive occurrences by kind over a rolling
24 hours. A saved Pulse card must have the exact occurrence ID and admission
timestamp in an owned Chat. A shipment needs its saved card and an owned
shipment claim. Recovery and watchdog need the exact notice ID and timestamp
in the owned Chat. Older and unmatched claims appear separately. A complete
empty read and an unavailable read have distinct states.

Whole Morning Briefings and combined Evening look-aheads have their own
publication keys. Activity checks the owned scheduled task, the canonical
message identity and the attached cards. A combined evening is one publication
even when its findings span multiple source kinds or its task is retried.
Verified standalone ranked calendar and evening finding cards have separate
kind counts. A save verifies both production and in-app delivery for this
cohort. Passive views and candidates suppressed before a durable record have
no count here. Older standalone evening lanes are outside the combined cohort.

Monthly renewals count one whole digest when its owned Chat message has the
stable publication ID, the exact admission time and its structured digest
part. Older PostgreSQL rows with random message IDs remain record-only.
Tracked email work closed counts the group receipt and its exact saved card,
once per sent-reply publication. The individual commitment receipts support
settlement and contribute no extra deliveries. Missing, hidden or inaccessible
messages leave their claims unresolved. Neither producer has an attributable
model cost in this report.

A phone policy receipt can coexist with in-app delivery. Linked occurrences
are deduplicated and grouped by quiet hours, sleep window and daily cap.
Watchdog records link through the opaque outbox key and owner-local policy
channel matched to an owned episode delivered in the previous 24 hours. Unlinked policy receipts show reason counts with no moment
denominator. Transport failures and the absence of a receipt have no hold
reason. The owner-granted weekly audit retains its own opportunity, source
revision and missed-stage evidence.

Publishing model cost is attributed once to the owned scheduled task that
produced the exact canonical Morning Briefing or combined Evening look-ahead.
Provider-reported amounts and token-rate estimates retain separate subtotals.
The average covers publications with settled attributable evidence. The cost of
a shared operation stays on the whole publication, including when individual
cards can be tied to it. Cards with multiple possible parents or no proven link
have unknown individual cost. Historical empty ledgers, unresolved attempts
and older publications without an exact link stay unknown. A Briefing with
durable no-dispatch evidence can record zero model cost. The amounts exclude
intake, phone transport and infrastructure charges.

The Firestore scheduler can retain a private digest of the saved Pulse or
life awareness decision. It binds an owner, schedule occurrence, task,
conversation, message, moment, timestamp and erasure generation. Activity and
Costs require the completed task, its one saved candidate, one matching Chat
message across the task's history and an empty call and cost ledger to show
zero for that card. A missing digest gives no zero-cost credit. A priced
execution stays at the job level even when only one card is visible.

For day-of Calendar conflicts, both stores verify the original owned Chat
message and its conflict card. A copy at the same timestamp cannot stand in
for a hidden original. Other imported records without a stable message
identity retain their existing matching rules.

Explicit dismissals cover linked Plan needs review, trip and Thanksgiving
suggestions. Chat supports revisioned ratings on atomically linked Pulse
alert cards, including calendar changes, mail, bills, commitments and planning
cards. Earlier cards without a rating receipt and multi-card scheduled
publications are outside this cohort. Archived tasks, protocol acknowledgements
and unmarked cards add no positive feedback.
