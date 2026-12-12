# D4 traffic-aware leave times

Settings → Leave times saves one driving trip at a time. The owner chooses a timed, accepted, in-person occurrence from an owner-owned Calendar selected for details. They choose a confirmed saved origin, such as Home, the confirmed venue, and the time zone at each end. The event venue must match exactly one saved place. The route grant binds the Calendar selection, the occurrence, and both saved place revisions. This permission lets the assistant share those addresses with Apple Maps for this trip. Home uses the same address confirmation as other saved places.

The installed worker respects the operator’s existing `PROACTIVE_LEAVE_TRIPS_ENABLED` setting, which defaults off. Docker Compose and the Cloud Run deployment script pass the opt-in to the agent and web service. A local queue uses the poller. Cloud Tasks uses a scheduled callback bound to the saved revision, and the ordinary maintenance sweep recovers missed enqueue or execution. Release write pause, restore rehearsal, and the inert queue stop processing. The existing MapKit configuration supplies directions.

The worker subtracts the current drive duration and ten minutes from the event start instant. The estimate must be less than two minutes old and match both endpoints. The worker refreshes traffic near the saved deadline. Delivery qualifies from that deadline through the next 60 seconds, excluding the upper bound. A time-only move replaces the pending deadline, a changed venue needs new confirmation, and cancellation clears the wake.

Upcoming events pauses leave notices while preserving the trip and its route grant. Settings provides withdrawal even while setup is disabled. The worker checks authority before disclosing either address. Each phone attempt rechecks permission, the current occurrence, notification policy, and the deadline. A confirmed policy hold such as the overnight window is shown in Settings after the leave notice is saved in chat. If the provider outcome is ambiguous, the phone result remains unconfirmed. Unavailable directions or a trip that needs review leave the ordinary fixed lead eligible. The Pulse ledger prevents publishing both notices for the same covered occurrence.

Local qualification uses disposable PostgreSQL and Firestore transactions, fictional Calendar and Maps inputs, and inert scheduled callbacks and phone delivery. Actual installed queue permissions and timing, live provider estimates, and presentation on the owner’s device require live acceptance.

The same saved trip can inform the scheduled evening and morning briefings.
The evening flags a verified overlap for tomorrow. The morning can also flag
an insufficient driving window on the appointment day and two days before.
A route estimate uses the saved endpoints of that trip. A conflicting calendar
entry alone cannot confirm another person's availability. The separate trip
wake retains control of the leave-by interrupt. General briefings show a private
appointment as Busy and omit its venue. The timing proposal still uses the
owner-approved trip and its verified sources.

## Moving a workspace from PostgreSQL to Firestore

Withdraw any saved trip’s route permission in Settings before requesting a
default PostgreSQL workspace export. The exporter checks that the trip is
revoked and its pending wake is cleared. Its manifest records `leave_trips`
as installation-local. Saved places are part of the portable records. A
compatible Firestore import can restore those places, and the owner must
confirm a new trip on the destination before a route can be requested.

Withdrawing the trip clears the leave-trip export guard. At schema 0177,
the version 6 exporter records which of `news_feedback`, `news_profiles`,
`payroll_sources`, and `weekly_signal_evidence` were empty in the export
snapshot. Any populated table in that group, or any unrecognized table,
prevents complete cutover. Derived health data stays on the source
installation. Use a compatible importer and verify the manifest's coverage
before activation. [Workspace migration](../workspace-migration.md)

When a confirmed calendar commitment at the saved origin would end too late for an approved trip, the morning review shows its end time, the estimated drive and the buffered departure time. It asks the owner to confirm coverage or change the appointment. When two confirmed household appointments overlap and a location is missing, the briefing asks for that location. A named driving handoff still depends on the separately confirmed driver, shared availability, destinations and route evidence. The review stays in the morning stack. The approved trip keeps its own leave alert.
