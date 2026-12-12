# H2 weekly missed-signal audit

The first slice covers confirmed timed in-person commitments that the owner accepted on one explicitly enrolled calendar. The weekly job runs at Monday 09:00 in the enrolled timezone. It assigns occurrences to the previous civil week by scheduled start. An eligible occurrence needs a source observation by the opening of its 45-minute lead window. Enrollment must precede the earliest possible lead window for the audited week.

The audit keeps a provider occurrence identity, including the original start for a recurring instance. Material source changes have a separate revision. The evidence reader must bind both the source observation and any delivered notice links to that revision and to the authorized owner and calendar. The audit verifies the linked Pulse ledger and in-app notice in the active store. A phone hold can coexist with an on-time in-app notice.

An evidenced miss requires a receipt proving lateness or a complete trace with a consistent first blocking stage. A complete trace can also establish intentional quiet, such as an existing pacing hold. Missing, inconsistent, or ambiguous execution evidence leaves an eligible opportunity unresolved. The report shows available opportunity counts and distinguishes a verified empty week from unavailable coverage. Misses are ranked by earliest deadline and then by opaque occurrence key. Improvements shows the first five, the total, and opaque source references.

The weekly job uses an opt-in schedule grant and the existing improvement proposal ledger on both stores. The grant revision and current task lease are checked in the same transaction as filing. Each active source grant has at most one durable report per owner-local week. Improvements ranks at most five confirmed misses across the enrolled sources for that civil week. Withdrawal removes the grant, prevents pending files, and suppresses reports at read time. New grants start prospectively. Improvements reads the report as an owner-only advisory with no proposal actions.

## Opening the report

Sign in as the installation owner and select **Open weekly Improvements** from **Settings**. This opens the read-only weekly report page even with the development preview disabled. A report is available only while its source grant is active.

## Enrollment and prospective collection

In **Settings**, select the configured Pulse account’s primary calendar and confirm that it is owner-owned and has no shared, participant-restricted, or restricted work content. **Enable weekly audit** binds the exact source, Pulse account credential, Pulse schedule and cadence, owner timezone, and grant revision. Unsupported, delegated, other-account and private sources are outside this slice. Calendar event content stays out of the audit ledger.

An independent 20-minute job reads only the granted calendar, up to two hours ahead. It records coverage and up to 30 opaque occurrence facts per observation. An oversized, truncated, failed, or missing read leaves coverage incomplete. Actual Pulse runs record bounded, revision-bound outcomes and any matching saved in-app notice. The Monday job reads that evidence without accessing the provider. A gap or conflicting trace leaves the affected outcome unresolved. Upcoming events Off counts as intentional quiet only when the contemporaneous Pulse evidence supports it across the lead window. Preference changes, unreadable settings, and older traces without preference evidence leave the outcome unresolved unless a verified on-time in-app notice establishes delivery. Filing never uses the current switch to explain a past week. Evidence expires after 21 days and the ordinary sweeps remove expired batches.

**Withdraw weekly audit** clears the grant and disables both jobs. Every provider read and storage commit is fenced by current authority. Work already running discards the result if withdrawal wins. A fresh opt-in has a different revision and queued work from the earlier revision cannot use it. The report remains advisory and visible only under its current authority.

## Commitment alerts and shipment notices

Commitments and shipments have separate, default-off consent controls in Settings. Enable the commitment audit to include the owner’s commitments covered by the same six-hour interruption window as Pulse. An exact scheduled morning commitment card can also satisfy delivery when it matches the shared delivery ledger. Complete matching Pulse evidence can establish a read or selection failure. A recorded, continuous hold or snooze can establish intentional quiet. An incomplete history, changing preference, or missing observation stays unresolved.

Enable the shipment audit to use verified owner-admitted delivery dates already saved by the ordinary mail intake. The collector looks ahead one civil day and the audit binds to the existing Daily Briefing schedule. Its publication window is 04:00 to noon in the enrolled timezone. An observed replacement before the old window opens can retire the old date as quiet. An atomic write rejection following admission can establish a delivery failure when an exact saved retry did not succeed. Missing traces, an ambiguous write, and source changes without matching decision evidence stay unresolved. Shipment coverage is shown as partial when verified opportunities exist because those observations cannot establish a complete upstream denominator.

## Rehearsal and remaining scope

The prospective rehearsal uses synthetic accounts and provider responses, advances the worker’s clock through a week, and uses the normal scheduler and evidence adapters on both disposable stores. With `H2_PROSPECTIVE_BROWSER=1` and `H2_PROSPECTIVE_PROOF_DIR`, it also enrolls and withdraws through ordinary signed-in Settings and reopens the report through the normal owner link. Prior preview and restored-report evidence stays separate. An authentic owner-week still needs explicit enrollment and contemporaneous evidence from the real installation.

## Owner-authored school forms on Firestore

The Firestore Settings grant covers only verified owner-authored school forms. It binds the current Daily Briefing and built-in Evening Look-ahead schedules. The collector reads admitted C2 date projections three owner-local civil days before cutoff and checks linked message metadata. Contact-authored, participant-shared, legacy, superseded, and hidden sources do not enter the audit. The collector stores opaque occurrence and source revision references. It makes no mailbox requests.

Daily Briefing uses the cutoff two civil days ahead. The evening check uses the next civil day. Each invocation records a separate attempt when the exact source is available. The Firestore publisher records a saved receipt with the notice and school moment in the same transaction. The producer can also record an explicit reminder opt-out or a definite atomic write rejection. The receipt identifies the attempt across lease renewals. A later exact save wins. Both phases must have witnessed attempts and consistent dispositions to classify a quiet opportunity or a confirmed publication miss. A missing phase, interrupted retry, source revision change, or mixed dispositions remains unresolved.

Monday filing is advisory and uses the existing owner-only Improvements link and shared top-five policy. The school denominator is partial. Withdrawal fences evidence writes, filing, and readback. Fresh enrollment receives a new grant revision. The synthetic school week does not fulfill the original requirement for an authorized operating week in the owner's installation.
