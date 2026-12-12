# Household mail sharing

The first G4 mail increment shares **one unread count for one dedicated Household logistics label in web owner Settings**. All categories and uses start Off. The participant applies their own label in Gmail. The app uses the chosen label and ignores the message content.

1. The signed-in owner opens **Settings → Household mail sharing** and creates a mail sign-in link for the other adult. The owner can copy the link. Creating the invitation sends no notice.
2. The adult opens the link and signs in with their own Gmail account. The app confirms the invited Google identity against the authenticated Gmail profile. The invitation expires after 24 hours and is spent after a successful connection. Signing in leaves sharing Off.
3. The adult chooses a user-created label and explicitly confirms **Share unread count in owner Settings**. The owner’s **View shared count** action shows the current count, including **0 unread**, or distinguishes **Off** from **Couldn’t verify sharing**.
4. The adult can stop sharing from their session or sign in again with identity-only access to withdraw. Withdrawal invalidates open counts and pending responses and clears the stored credential. Successful account replacement starts Off. Failed replacement preserves the confirmed sharing. While open, the owner view verifies the saved permission without calling Gmail.

The grant and credential have their own record, epoch, account generation, and revision. Calendar and driving permissions confer no mail access. On the owner read path the grant is checked before credential refresh, before the authenticated profile and exact-label requests, and again before responding. The owner response contains the unread count and a short-lived reference for checking permission. Nothing in this feature calls message, thread, history, search, or send endpoints. It feeds no ingest, embedding, model, notification, or briefing pipeline.

The feature is disabled by default. A self-hosted web installation can make it available through the existing `GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED` opt-in. It requires signed-in owner Settings, a distinct mail OAuth client with metadata permission, and the exact HTTPS `/api/household-mail-sharing` callback on the Settings origin. The first authenticated invitation can initialize an empty installation using its configured mail epoch. The participant still has to sign in and approve the exact label before the owner can read anything. Portable transfer carries a scrubbed Off record with a fresh recovery epoch. Privacy erasure clears the grant and credential on both stores.

## Schema and recovery

PostgreSQL migration 0153 adds `household_mail_consents` after C7’s exact 0152 checkpoint `d00bbc5bb3332c97b691540fd7f3840558a2034b`. Firestore keeps the separate installation-scoped `householdMailConsentRecords` collection. The migration starts with no grant or credential and leaves Calendar, school settings, and prior records intact.

To rehearse recovery after restoring an older backup, pause ingress, drain workers, set the queue to inert, and disable the mail preview. Select a fresh `GOOGLE_HOUSEHOLD_MAIL_EPOCH` outside the backup. Run `pnpm recovery:household-mail --owner <owner UUID>` in development or test against the allocator-owned loopback PostgreSQL database or a demo Firestore emulator installation. The command confirms the singleton owner, rejects epoch reuse, clears the restored mail grant and credential, and reads back the empty record. The Calendar recovery command and its epoch operate separately. Mail stays unavailable until its configured epoch matches the prepared record.

The schema 0170 review retains the frozen 0153 record and grant format. An existing record with an unexpected epoch blocks reads and new invitations. First-invitation initialization cannot replace that record. The guarded recovery command remains limited to disposable targets. The Mail opt-in is independent of G4 Calendar, C7 school and rota, D2 Calendar changes and D4 leave-by. Mail grants only the Settings count. Live Gmail OAuth and an installed backup recovery remain separate qualification steps.

## School form deadlines

School review uses a separate grant for one exact user-created label. After signing in through the invitation, the participant chooses the school label and selects **Allow school deadline review**. The count grant leaves school sharing off. Removing the school grant deletes the saved deadline projections. Whole-Mail withdrawal, account replacement, recovery, and portable transfer clear school sharing.

The Gmail contextual card offers **Share form deadline** for the independently signed-in participant. Opening the card makes no Gmail read. The card carries a short-lived reference to the selected message, account generation, consent revision, and recovery epoch. On the participant's click, the server verifies Google's deployment identity for the exact endpoint, verifies the signed Google user identity for the add-on client, and matches the bearer account before any Gmail request. The Gmail request uses only the action's temporary credentials. It checks the current message's label before loading its content and again before saving. The write also checks consent atomically. The adapter addresses only the selected message, even though Google's add-on scope can authorize its thread.

The adapter accepts a plain-text message or the exact plain-text alternative, and withholds replies, forwards with recognizable quote markers, ambiguous dates, and unsupported content. The deterministic school parser supplies the form name and due date. The signed-in owner selects **View shared school deadlines** in Settings to see those two values and a **Participant-shared** attribution. The view checks the current school permission every ten seconds without contacting Gmail. Withdrawal or a failed check clears the rows. Closing or hiding the page also clears the view. Neither the projection nor the Gmail action creates an owner Mail ingest entry, a sender-authenticated B9 fact, a model input, a notification, or a briefing.

The inert [deployment manifest fixture](fixtures/household-school-gmail-addon.json) shows the Google Workspace HTTP add-on contract. Both the trigger and action target the existing `POST /api/household-mail-sharing` endpoint. Google sends JSON; browser Settings continues to post origin-checked forms. The optional `GOOGLE_HOUSEHOLD_SCHOOL_ADDON_CLIENT_ID` and `GOOGLE_HOUSEHOLD_SCHOOL_ADDON_SERVICE_ACCOUNT` identify a distinct Google Workspace add-on deployment. They default to empty. The fixture has no live registration, installation, or authorization. Before enabling the feature, qualify serving and rollback readers for the optional school grant in the existing consent record. Older readers validate the record strictly.

## Participant Mail visibility by path

| Entry point | Required permission | Owner sees |
| --- | --- | --- |
| Household Mail Settings unread count | A current unread-count grant for the participant's exact logistics label | Unread count only |
| Gmail card and share action | The participant's current school-review grant and an explicit click for the verified message carrying the exact school label | The Gmail card shows instructions and the share outcome to the participant |
| Household Mail Settings school deadlines | A signed-in owner and a current school-review grant | Saved form name, due date, and participant-shared attribution |
| Chat, mobile cards, notifications, briefings and shared summaries | No participant Mail use is configured | No projection from either G4 grant |

Count and school views use distinct permission references. Opening or rechecking saved school deadlines performs no Gmail read. Owner and assistant Gmail intake have their own mailbox credentials and canonical evidence, including B9 school notices. They do not receive the participant credential or the G4 deadline projection.
