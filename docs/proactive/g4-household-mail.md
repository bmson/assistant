# Household mail sharing

The first G4 mail increment shares **one unread count for one dedicated Household logistics label in web owner Settings**. All categories and uses start Off. The participant applies their own label in Gmail. The app uses the chosen label and ignores the message content.

1. The signed-in owner opens **Settings → Household mail sharing** and creates a mail sign-in link for the other adult. The owner can copy the link. Creating the invitation sends no notice.
2. The adult opens the link and signs in with their own Gmail account. The app confirms the invited Google identity against the authenticated Gmail profile. The invitation expires after 24 hours and is spent after a successful connection. Signing in leaves sharing Off.
3. The adult chooses a user-created label and explicitly confirms **Share unread count in owner Settings**. The owner’s **View shared count** action shows the current count, including **0 unread**, or distinguishes **Off** from **Couldn’t verify sharing**.
4. The adult can stop sharing from their session or sign in again with identity-only access to withdraw. Withdrawal invalidates open counts and pending responses and clears the stored credential. Successful account replacement starts Off. Failed replacement preserves the confirmed sharing. While open, the owner view verifies the saved permission without calling Gmail.

The grant and credential have their own record, epoch, account generation, and revision. Calendar and driving permissions confer no mail access. On the owner read path the grant is checked before credential refresh, before the authenticated profile and exact-label requests, and again before responding. The owner response contains the unread count and a short-lived reference for checking permission. Nothing in this feature calls message, thread, history, search, or send endpoints. It feeds no ingest, embedding, model, notification, or briefing pipeline.

The feature is disabled by default and limited to development/test. The preview uses a separate mail OAuth client with metadata permission, an HTTPS callback on the same origin, and a dedicated epoch held in deployment configuration outside backups. If a restored record has a different epoch, reads remain closed. Portable transfer excludes the authority. Privacy erasure clears the grant and credential on both stores. Hosted OAuth and recovery qualification remain future gates.

The PostgreSQL record needs the reserved 0153 migration after C7’s frozen 0152 checkpoint. Before integration, the isolated PostgreSQL test provisions just the new table as a fixture. Firestore uses a separate installation-scoped collection.
