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

## F4 · Verbatim dictated email

**Goal.** Carry the owner-confirmed wording through draft creation, approval, and the outbound message.

**Evidence.** The prior path could rewrite a model-supplied Gmail body, append a signature, and interpret it as Markdown. A synthetic plaintext rendering probe also showed that it collapsed blank lines and removed literal emphasis markers.

**Confirm the body.** In Chat or Talk, dictate “Email Robin and say, This is a test.” Review the transcription in Chat and submit it, or finish the utterance in Talk. The send approval shows the exact body. “Email Robin and rewrite this, This is a test.” explicitly asks for a proposal. The approval shows the original, the proposed wording and the diff, with a separate choice for each. “Draft an email to Robin and say, This is a test.” saves a literal draft without sending it.

When the address or body boundary is unclear, the iPhone opens Confirm email body. Enter or dictate into its recipient and message fields. Cancel leaves the operation unsubmitted. Requests such as “Draft an email about the schedule” still use free-form composition. Older marked requests and their rewrite reviews still open through the existing approval flow.

**Implementation.** The phone submits the confirmed body with the ordinary chat operation. Both stores resolve a name within admission and bind retries to the submitted recipient, body and explicit draft or rewrite choice. The dispatcher uses the stored address and body. Draft and send use literal plaintext. Both approval stores validate the recorded choice inside the existing approval transaction. The chat and inbox show email-specific fields, while prior records without a confirmed source show the stored body. Reopening the chat reads the original approval and any selected rewrite from storage.

**Verification.** Script the ordinary chat entry point against disposable PostgreSQL and Firestore stores. Decode the inert Gmail capture and compare it with the confirmed body, including punctuation and line breaks. Verify a rewrite, stale and rejected edits, decline, and reopening by approval ID. Render the allowlisted review on web and iPhone.

**Scope.** The boundary begins at confirmed text. Speech recognizer accuracy and Gmail delivery are outside the synthetic fixture.
