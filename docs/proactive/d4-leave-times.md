# D4 traffic-aware leave times

In the local preview, Settings → Leave times saves one driving trip at a time. The owner chooses a timed, accepted, in-person occurrence from an owner-owned Calendar selected for details, two confirmed saved places, and a time zone for each endpoint. The venue must match exactly one active saved place. The owner explicitly permits both addresses to be shared with Apple Maps for this occurrence. Settings reads back the saved trip and provides a withdrawal control.

The local worker picks up the durable wake in PostgreSQL or Firestore. It rereads the exact occurrence and checks Calendar and place revisions before disclosing either address. It uses Apple's driving duration for departure now and subtracts it plus ten minutes from the event start instant. A route estimate must be under two minutes old. The deadline and next check are persisted. The worker rechecks traffic near the deadline and qualifies from the computed time through the following 60-second window, excluding the upper bound. A late wake records a miss.

A time-only move before the notice replaces the pending deadline. A different venue or a change in authority requires owner review. A cancellation stops the wake. The final read and the Pulse admission transaction fence changed evidence and concurrent workers. The notice and Pulse ledger entry are saved atomically with the trip outcome. A covered occurrence suppresses the fixed travel lead. The owner’s notification rules can hold the phone attempt while the card remains in chat.

`PROACTIVE_LEAVE_TRIPS_ENABLED` defaults off. The preview requires the local worker and stays disabled in production. Local verification uses fictional Calendar and Maps responses and an inert notification sink. Hosted qualification checks the exact schema 0156 images and the populated upgrade. Live provider behavior, phone presentation, and workspace transfer of trip permission remain open.

The same saved trip can inform the scheduled evening and morning briefings.
The evening flags a verified overlap for tomorrow. The morning can also flag
an insufficient driving window on the appointment day and two days before.
A route estimate uses the saved endpoints of that trip. A conflicting calendar
entry alone cannot confirm another person's availability. The separate trip
wake retains control of the leave-by interrupt.
