# Household mail sharing

The first G4 mail increment shares **one unread count for one dedicated Household logistics label in web owner Settings**. All categories and uses start Off. The participant applies their own label in Gmail. The app uses the chosen label and ignores the message content.

1. The signed-in owner opens **Settings → Household mail sharing** and creates a mail sign-in link for the other adult. The owner can copy the link. Creating the invitation sends no notice.
2. The adult opens the link and signs in with their own Gmail account. The app confirms the invited Google identity against the authenticated Gmail profile. The invitation expires after 24 hours and is spent after a successful connection. Signing in leaves sharing Off.
3. The adult chooses a user-created label and explicitly confirms **Share unread count in owner Settings**. The owner’s **View shared count** action shows the current count, including **0 unread**, or distinguishes **Off** from **Couldn’t verify sharing**.
4. The adult can stop sharing from their session or sign in again with identity-only access to withdraw. Withdrawal invalidates open counts and pending responses and clears the stored credential. Successful account replacement starts Off. Failed replacement preserves the confirmed sharing. While open, the owner view verifies the saved permission without calling Gmail.

The grant and credential have their own record, epoch, account generation, and revision. Calendar and driving permissions confer no mail access. On the owner read path the grant is checked before credential refresh, before the authenticated profile and exact-label requests, and again before responding. The owner response contains the unread count and a short-lived reference for checking permission. Nothing in this feature calls message, thread, history, search, or send endpoints. It feeds no ingest, embedding, model, notification, or briefing pipeline.

The feature is disabled by default and limited to development/test. It uses a separate mail OAuth client with metadata permission and an HTTPS callback on the Settings origin. Portable transfer carries a scrubbed Off record with a fresh recovery epoch. Privacy erasure clears the grant and credential on both stores.

## Local schema and recovery

PostgreSQL migration 0153 adds `household_mail_consents` after C7’s exact 0152 checkpoint `52bd49aee6f1d0a769eb1a05c6b61038cd9dbea3`. Firestore keeps the separate installation-scoped `householdMailConsentRecords` collection. The migration starts with no grant or credential and leaves Calendar, school settings, and prior records intact.

For initial local setup and after restoring an older backup, pause ingress, drain workers, set the queue to inert, and disable the mail preview. Select a fresh `GOOGLE_HOUSEHOLD_MAIL_EPOCH` outside the backup. Run `pnpm recovery:household-mail --owner <owner UUID>` in development or test against the allocator-owned loopback PostgreSQL database or a demo Firestore emulator installation. The command confirms the singleton owner, rejects epoch reuse, clears the restored mail grant and credential, and reads back the empty record. The Calendar recovery command and its epoch operate separately. Mail stays unavailable until its configured epoch matches the prepared record.

The 0153 candidate is stacked on C7 review #1069 and preserves the exact frozen migration history through 0152. The 0153 source declarations and fixtures target 153. Hosted image, real Gmail OAuth, and managed-backup restore qualification remain open.
