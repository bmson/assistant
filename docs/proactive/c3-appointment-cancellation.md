# C3 appointment cancellation and rescheduling

The first slice tracks a synthetic appointment from direct mail admission through the existing Commitments list. A confirmed appointment creates an open commitment. A later matching cancellation resolves the same row and records the admitted Gmail channel message ID as evidence. The booking occurrence retains the cancellation source and receipt time. Both writes settle in the same transaction as mail admission.

The supported notices are standalone sender-authored confirmations and cancellations from authenticated known senders. For example, `Appointment RX-314 is confirmed for 2026-11-26T19:00:00Z.` The notice must include a printed booking reference. Matching uses the owner, mailbox, exact sender address, provider thread and reference. Any stated cancellation time must match the confirmation. A reference-only cancellation is supported within that same source binding.

The replay exercises normal direct mail intake and the production read functions used by the mobile Commitments endpoint. It records the original reminder, checks wrong-owner and conflicting notices, then independently reads the open and closed lists and canonical evidence after admission. Exactly the matched commitment should move to Recently closed. The iOS fixture separately checks that reopening Open loops refreshes the cached list and removes only the cancelled appointment.

This slice covers confirmations admitted before their cancellations. Existing unlinked commitments, other email formats, cross-thread notices, cancellation-first delivery, paid-bill closure remain separate acceptance work.

## S10 rescheduling

An authenticated same-thread notice can also reschedule an already-linked, open appointment. The body must give one completed change, the original local time, the replacement local time, an explicit supported shared zone and the printed booking reference. Ordinary forms such as “we moved … from … to …” and “your appointment is now on … instead of …” both work. Month names and AM/PM times are supported. When a year is omitted, the parser uses the next occurrence after receipt and checks any stated weekday.

The old reminder keeps its original time and resolves with the admitted mail reference. The new reminder links to the same booking and the rescheduling message. The intake transaction writes both changes and advances the booking together. On iPhone, reopening Open loops refreshes the list and shows the old date and time in Recently closed. The current appointment shows its new time in the device time zone.

The acceptance replay keeps a separate camp reminder open, checks duplicate and conflicting mail, and verifies the durable results through the normal commitments read functions on both databases. Proposals, quoted material, missing source identity, incomplete times, uncertain time zones and notices that disagree with the active appointment leave it open. Unlinked appointments and general free-form mail remain outside this slice.

## Sent replies

Direct mail admission opens a draft commitment when an authenticated known correspondent explicitly requests an email reply. The commitment binds the admitted original message, RFC Message-ID, provider thread, corresponding address and mailbox. A separate request from the same sender gets its own commitment.

The read-only mailbox sync checks up to 12 linked commitments per poll. It checkpoints the last immutable reply source key per owner and mailbox under the existing sync lease and privacy generation. The next poll continues after that key, even if that commitment resolved in the meantime. The scan starts again at the beginning after reaching the end, so new keys behind the checkpoint are picked up on the next pass. It requires a connected Gmail profile matching the bound mailbox and checks only the linked threads. For an ordinary reply request, one later provider-confirmed sent item must name the original as its immediate reply parent, address the original correspondent as its sole recipient and contain substantive sender-authored text. A draft, a different sender or recipient, quoted text alone, conflicting headers or duplicate matching sent items leave the commitment open.

A sent reply can also settle earlier, separately admitted requests for the same appointment change. It must name the immediate RFC parent and explicitly reference each earlier request. Both requests must come from the same authenticated correspondent and specify the same printed appointment, booking or reservation reference, original slot and replacement slot. The owner’s own words must explicitly request that change. The matcher supports weekday or ISO dates with optional times. It leaves missing, ambiguous, quoted, withdrawn and unrelated evidence open. Each commitment is settled separately under the current mailbox lease and privacy generation, with its original source message still visible at commit.

Settlement preserves the original commitment ID and source and records the sent Gmail and RFC message IDs in the resolution. The normal commitments reads show the same record in Recently closed. Re-reading the mailbox and replaying the original inbound item preserve the stored resolution. No Gmail send or draft mutation is involved.
