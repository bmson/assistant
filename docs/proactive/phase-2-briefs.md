# Phase 2 feature briefs

## C2 · Authenticated school form admission (S22 upstream)

Set `SCHOOL_FORM_ISSUERS` to the exact school email addresses authorized by the
installation owner. School mail must carry aligned DKIM in Gmail's trusted
authentication result. The existing authenticated owner identity may also
supply an explicit deadline. The extractor uses complete sender-authored
lines and preserves the original date-only payload and evidence sentence.

A correction or withdrawal must name the same form and reply directly to
its current source in the same owner mailbox, issuer and provider thread.
C1 stores the history and closes the previous version atomically with
admission. The current `school-form-deadline` signal carries the original
mail reference and its own source identity. Consumers use only `active`
signals from currently authorized sources. Withdrawal and uncertainty
versions keep the last known date for history and carry no publishable cutoff.

D8 owns reminder timing and delivery. The synthetic replay qualifies only
the supported date-only formats and the cases in its fixture set.

## C2 · Owner-authored gift arrivals

Ordinary direct Gmail admission can store a private gift arrival from the
configured owner. The aligned DKIM sender and addressed assistant mailbox
must be explicit. The supported standalone line is
“I received a gift from <giver@example.test> on 2026-12-07.”
The address must belong to exactly one owner-confirmed People record.
The signal carries the exact line, the arrival day, the separate source time,
and the canonical mail and contact identities.

A current reader rechecks the configured owner, current mailbox, readable
canonical source, sender evidence, and unique confirmed contact. Mail intake
does not turn a delivery, order, forward or quote into an owner confirmation.
The private thank-you producer can use this signal alongside owner-saved People notes.

## F4 · Verbatim dictated email

**Goal.** Carry the owner-confirmed wording through draft creation, approval, and the outbound message.

**Evidence.** The prior path could rewrite a model-supplied Gmail body, append a signature, and interpret it as Markdown. A synthetic plaintext rendering probe also showed that it collapsed blank lines and removed literal emphasis markers.

**Confirm the body.** In Chat or Talk, dictate “Email Robin and say, This is a test.” Review the transcription in Chat and submit it, or finish the utterance in Talk. The send approval shows the exact body. “Email Robin and rewrite this, This is a test.” explicitly asks for a proposal. The approval shows the original, the proposed wording and the diff, with a separate choice for each. “Draft an email to Robin and say, This is a test.” saves a literal draft without sending it.

When the address or body boundary is unclear, the iPhone opens Confirm email body. Enter or dictate into its recipient and message fields. Cancel leaves the operation unsubmitted. Requests such as “Draft an email about the schedule” still use free-form composition. Older marked requests and their rewrite reviews still open through the existing approval flow.

**Implementation.** The phone submits the confirmed body with the ordinary chat operation. Both stores resolve a name within admission and bind retries to the submitted recipient, body and explicit draft or rewrite choice. The dispatcher uses the stored address and body. Draft and send use literal plaintext. Both approval stores validate the recorded choice inside the existing approval transaction. The chat and inbox show email-specific fields, while prior records without a confirmed source show the stored body. Reopening the chat reads the original approval and any selected rewrite from storage.

**Verification.** Script the ordinary chat entry point against disposable PostgreSQL and Firestore stores. Decode the inert Gmail capture and compare it with the confirmed body, including punctuation and line breaks. Verify a rewrite, stale and rejected edits, decline, and reopening by approval ID. Render the allowlisted review on web and iPhone.

**Scope.** The boundary begins at confirmed text. Speech recognizer accuracy and Gmail delivery are outside the synthetic fixture.

## C2 · Typed mail notices and affirmative Security

The dated USD statement, medical/dental/vehicle appointment, and school
pickup/closure/break readers use explicit standalone sender-authored evidence.
School changes share the school-form sender authority. Other notices require
an authenticated known sender or owner and the exact addressed mailbox.
A changed or withdrawn notice must cite the current source using the same
issuer, thread and printed reference. C2 reuses the C3 time parser for an
explicit appointment move. C3 continues to own commitment closure.

The existing renewal reader retains separately stated statement, effective
and renewal dates and currency/amounts. Delivery accepts existing date-only
dispatches and a same-day window with explicit offsets. A carrier and
signature requirement must name that shipment. A date-only notice carries
no inferred window.

Gmail admission requires an affirmative event in a complete authenticated
sender line for the Security category. A generic login footer, quote or
unverifiable forward is ineligible. Current admission also checks prepared
scores before saving their category. Already completed historical admissions
are outside this slice. The 200 owner-labelled email accuracy observation
remains open.

### Extended mail signal reader compatibility

Initial Gmail intake continues to record legacy date-only deliveries, renewals, school forms and other previously supported facts. Before enabling `GMAIL_EXTENDED_SIGNAL_READERS_CONFIRMED=true`, qualify all serving, in-flight, rollback and recovery readers for statements, appointments, school notices and windowed deliveries on the installation's database. The previous reader at `0ae1d966` rejects all four shapes. After any extended write, keep rollback on a reader that accepts those saved records. Closing admission leaves those records readable on the new version. Messages previously completed with admission closed retain their original results.

A portable PostgreSQL export can contain these records. Preview the bundle and use `--confirm-extended-mail-signal-readers` with the Firestore import's `--write` after qualifying the destination. An import containing only legacy records continues to use the existing command. Security evidence and owner-chat watch consent remain independent from extended signal writes.
