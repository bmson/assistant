# Phase 2 feature briefs

## F4 · Verbatim dictated email

**Goal.** Carry the owner-confirmed wording through draft creation, approval, and the outbound message.

**Evidence.** The prior path could rewrite a model-supplied Gmail body, append a signature, and interpret it as Markdown. A synthetic plaintext rendering probe also showed that it collapsed blank lines and removed literal emphasis markers.

**Confirm the body.** In Chat or Talk, dictate “Email Robin and say, This is a test.” Review the transcription in Chat and submit it, or finish the utterance in Talk. The send approval shows the exact body. “Email Robin and rewrite this, This is a test.” explicitly asks for a proposal. The approval shows the original, the proposed wording and the diff, with a separate choice for each. “Draft an email to Robin and say, This is a test.” saves a literal draft without sending it.

When the address or body boundary is unclear, the iPhone opens Confirm email body. Enter or dictate into its recipient and message fields. Cancel leaves the operation unsubmitted. Requests such as “Draft an email about the schedule” still use free-form composition. Older marked requests and their rewrite reviews still open through the existing approval flow.

**Implementation.** The phone submits the confirmed body with the ordinary chat operation. Both stores resolve a name within admission and bind retries to the submitted recipient, body and explicit draft or rewrite choice. The dispatcher uses the stored address and body. Draft and send use literal plaintext. Both approval stores validate the recorded choice inside the existing approval transaction. The chat and inbox show email-specific fields, while prior records without a confirmed source show the stored body. Reopening the chat reads the original approval and any selected rewrite from storage.

**Verification.** Script the ordinary chat entry point against disposable PostgreSQL and Firestore stores. Decode the inert Gmail capture and compare it with the confirmed body, including punctuation and line breaks. Verify a rewrite, stale and rejected edits, decline, and reopening by approval ID. Render the allowlisted review on web and iPhone.

**Scope.** The boundary begins at confirmed text. Speech recognizer accuracy and Gmail delivery are outside the synthetic fixture.
