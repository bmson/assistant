# G2 health summary consent

## Check a summary on an iPhone

In **Settings → Services → Health summaries**, enable a category and allow access in Apple Health. After a daily summary appears, choose **Check summary format on this iPhone**. The check uses the current owner time zone and the already available observation. It verifies the bounds and exact encoded fields for that category and discards the encoded bytes. It never reads a second category, requests additional permission, writes a file or contacts the server. A successful check confirms the local format only.

## Fictional sharing preview

The local preview uses built-in synthetic observations. The iPhone derives each daily summary before sending it. Sleep & wake, Steps, and Workouts start off and each needs an explicit confirmation. An active kind with no current observation displays “No summary available.” Only a submitted observation can display zero. A missing wake time is unavailable.

A debug iPhone build opens **Settings → Health summaries** on an existing verified connection with a revocable owner-device key. The route also uses the ordinary signed-in owner browser session on the disposable Firestore emulator. Browser mutations require the configured origin. The shared installation bearer cannot enroll a publisher. A separately verified publisher starts off and an explicit opt-in replaces the previous publisher and its summaries. The same owner-device credential represents the same publisher until it is replaced or revoked.

The canonical route is `GET /api/mobile/v1/derived-health`. The app sends the current owner, scope and expected revision on `POST`, then correlates the receipt and a fresh read with the exact operation. A lost response is resolved by reading the same operation. `PUT` validates the aggregate shape, date, bounds and the kind’s current grant revision; the independent sandbox gate restricts the web route to the synthetic Firestore preview. A device-authenticated consent change or upload also checks that the device is still active in the Firestore transaction that saves it. Stopping one kind increments the consent revision and removes that kind’s data in one transaction. The app pauses sends for an unresolved withdrawal. Erasure deletes the full record, and the existing erasure generation changes the scope so delayed requests are stale.

Each summary expires 30 × 24 hours after the beginning of its owner-local day. This intentionally bounds late uploads and prevents a replay after deletion from resetting expiry. The read boundary is inclusive and independent of cleanup. The normal maintenance sweep physically removes due values from the bounded owner row or document. The preview exposes the latest retained daily summary only.

The web and iPhone previews also remove each open summary at its own server deadline. Restoring the screen rechecks expiry. A missing or invalid deadline hides that summary while leaving sharing controls and other current summaries available.

## Export and recovery

| Surface                                               | Behavior                                                                                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinary owner data export                            | The export is the existing long-term memory export. G2 values, publisher identity and grants are absent from its explicit projection.                                                                           |
| Workspace transfer                                    | The `derived_health` table is a checksummed runtime exclusion. The import has no mapping for G2 records. A fresh destination starts off.                                                                        |
| Repository PostgreSQL pre-migration dump              | Table data is explicitly excluded. A dump taken with other tooling may retain the entire row.                                                                                                                   |
| Managed Firestore snapshot, scheduled backup, or PITR | A full copy can retain the synthetic document and old grants. Local emulator tests do not establish exclusion or deletion for these copies.                                                                     |
| Restore                                               | Supported local restore rotates the service-owned activation authority before the preview can reopen. Grants from the restored store remain off. Erasure of a live store does not remove historical raw copies. |

The web route and Settings preview start off. For synthetic local testing, use `PERSISTENCE_DRIVER=firestore` with a loopback `FIRESTORE_EMULATOR_HOST` and a `demo-` project. Set a fresh `G2_SYNTHETIC_SANDBOX` UUID and an absolute `G2_ACTIVATION_DIRECTORY`, and keep `G2_SELF_HOSTED_ENABLED=false`. Initialize the authority as described below. Sign in again with the verified owner account, such as a local Firestore passkey, and open **Settings → Health summary sharing**. Enable each desired kind separately. Localhost authentication bypass cannot enable sharing.

The web uses Firestore. Legacy PostgreSQL activation and recovery commands retain their original scope. That authority cannot authorize the Firestore route or Settings panel. The preview stays closed in production builds, hosted Cloud Run, and managed Firestore. The debug iPhone preview uses fictional inputs. Browser Settings loads consent controls first. **View health summaries** makes a fresh, uncached owner read for the private aggregates. Validation errors are generic and summary payloads stay out of logs and consent receipts.

## Synthetic morning briefing

With Sleep & wake sharing enabled, the debug preview offers **Use for morning briefings**, which starts off. Changing that choice clears the previously shared sleep sample. HealthKit access on the phone and the G2 sleep summary grant do not enable briefing use by themselves.

An accepted same-day wake can advance the ordinary brief when the summary arrived within 15 minutes of the observed wake and the sweep runs within the same window. Foreground and cron use the same daily claim. The worker verifies the current grant again in the publication transaction. The ordinary briefing remains available when the observation is missing, late, stale, unclear or withdrawn. The owner's overnight window continues to govern ambient push.

The early authorization stays alongside the G2 record under the installation-local transfer exclusion. It expires at the ordinary briefing time and is removed on sleep-sharing withdrawal or when the sleep summary changes. Ordinary task triggers carry the scheduled fallback time. Saved messages, cards, search, push content and workspace transfer contain no health-derived content or consent identifiers.

**Check today’s suggestion** requests a fresh, uncached read in the private preview. The optional suggestion requires the current publisher, current sleep sharing and briefing-use consent, the owner's separate short-night preference, and a timely same-day report of less than six hours of sleep. The shared moment score admits this private suggestion only when the reported sleep bounds and observed wake describe one consistent, unambiguous episode. Incomplete timing can still appear in the Health summary. This on-demand read has no delivery history. The suggestion is available only in private Health summary views. It makes no medical assessment.

The service account owns a private directory outside the database, emulator data, and every backup or transfer root. Configure its absolute path and run `pnpm exec tsx scripts/g2-activation.ts init` once for a new disposable preview. Leave this directory in place for ordinary restarts. The preview stays closed when the authority is absent, unreadable, damaged, or bound to a different store. A new directory must be provisioned explicitly and generates a new authority.

Before a supported local restore, stop and drain the preview service. Keep the authority directory outside the restore. Run the complete, foreground local restore or import command through `pnpm exec tsx scripts/g2-activation.ts recover -- <command> <args>`. The wrapper durably closes sharing before invoking the command, stays closed if it fails, and writes a fresh authority after success. If an interruption leaves a `recovery-lock` directory, verify that the wrapper, restore command, and preview are stopped before removing that lock directory and retrying the complete restore. Start the preview only after recovery succeeds. A direct rollback that bypasses this procedure and preserves the old authority can replay an old grant.

After recovery the owner signs in again and explicitly enables each desired kind. A preview device must also complete the ordinary pairing flow again. A restored session, pairing record, or grant cannot authorize G2. A fresh browser session may review and change its own consent on the disposable preview. Device uploads additionally require a pairing established after recovery. The procedure applies to local PostgreSQL and the Firestore emulator, including a portable PostgreSQL to Firestore transfer into a freshly provisioned destination.

Independent privacy review and the managed recovery evidence remain required before any real ingestion. HealthKit collection, actual-device behavior, and B8's 07:00 pilot are separate work.
