# C3 appointment cancellation and rescheduling

The first slice tracks a synthetic appointment from direct mail admission through the existing Commitments list. A confirmed appointment creates an open commitment. A later matching cancellation resolves the same row and records the admitted Gmail channel message ID as evidence. The booking occurrence retains the cancellation source and receipt time. Both writes settle in the same transaction as mail admission.

The supported notices are standalone sender-authored confirmations and cancellations from authenticated known senders. For example, `Appointment RX-314 is confirmed for 2026-11-26T19:00:00Z.` The notice must include a printed booking reference. Matching uses the owner, mailbox, exact sender address, provider thread and reference. Any stated cancellation time must match the confirmation. A reference-only cancellation is supported within that same source binding.

The replay exercises normal direct mail intake and the production read functions used by the mobile Commitments endpoint. It records the original reminder, checks wrong-owner and conflicting notices, then independently reads the open and closed lists and canonical evidence after admission. Exactly the matched commitment should move to Recently closed. The iOS fixture separately checks that reopening Open loops refreshes the cached list and removes only the cancelled appointment.

This slice covers confirmations admitted before their cancellations. Existing unlinked commitments, other email formats, cross-thread notices, cancellation-first delivery, paid-bill closure and sent-reply closure remain separate acceptance work.

## S10 rescheduling

An authenticated same-thread notice can also reschedule an already-linked, open appointment. The body must give one completed change, the original local time, the replacement local time, an explicit supported shared zone and the printed booking reference. Ordinary forms such as “we moved … from … to …” and “your appointment is now on … instead of …” both work. Month names and AM/PM times are supported. When a year is omitted, the parser uses the next occurrence after receipt and checks any stated weekday.

The old reminder keeps its original time and resolves with the admitted mail reference. The new reminder links to the same booking and the rescheduling message. The intake transaction writes both changes and advances the booking together. On iPhone, reopening Open loops refreshes the list and shows the old date and time in Recently closed. The current appointment shows its new time in the device time zone.

The acceptance replay keeps a separate camp reminder open, checks duplicate and conflicting mail, and verifies the durable results through the normal commitments read functions on both databases. Proposals, quoted material, missing source identity, incomplete times, uncertain time zones and notices that disagree with the active appointment leave it open. Unlinked appointments and general free-form mail remain outside this slice.
