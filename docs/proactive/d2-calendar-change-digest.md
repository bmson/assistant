# D2 calendar change digest

The opt-in digest runs calendar observation before Pulse applies interruption pacing. A fresh scan covers a rolling 14-day window including the endpoint. An initial observation seeds the baseline silently. A newer, confirmed change to the time, location, or cancellation appears in the **Calendar changes** group in the ordinary web Notifications conversation. The group makes no push or outbound call. Pulse can issue a separate, generic interrupt for a provider-confirmed time move, change between two known venues or cancellation within 24 hours, subject to the existing cap, kind settings, and phone policy. A complete authorized scan must confirm the source revision, and the save rechecks that selection. Details on the wider-window alert stay in Calendar changes. A confirmed move uses its exact observed revision, so a later move can return to a previously reported time. Earlier receipts that identify only the destination still suppress repeat alerts for that destination. Event leads still use the six-hour window.

Set `CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED=true` on both the agent and web services of a self-hosted installation with personal Google Calendar configured. The setting defaults to false. Connect the owner's personal account and save their detail sources in Calendar settings. School, Activity and Holidays selections use the [existing extended-purpose settings](README.md). An unconfigured installation or a connection without a selected detail calendar has no digest. The feature also stays off during a restore rehearsal or a release write pause. PostgreSQL needs the current migration tail including 0154. Firestore uses the installation-scoped `calendarChangeDigests` collection.

A fresh managed Pulse schedule and an unchanged, enabled revision-1 seed use a 10-minute cadence. Disabled schedules, owner edits and schedules without proven seed lineage retain their current cadence. The 20-minute synthetic test uses the managed schedule and includes queue delay. Live workload, costs and latency are unmeasured.

D2 reads explicitly selected detail calendars on the connected personal account after verifying provider ownership. Work remains availability-only. Calendar copies in a phone cache and household grants scoped to other uses provide no D2 detail authority. Both storage adapters bind the read and commit to the connection, selection revision, and privacy-erasure generation. Withdrawal rejects an older commit and removes the digest from Notifications on reopen.

An incomplete window or absent event establishes no cancellation. The reader follows pages within its budget and verifies missing prior occurrences by exact ID when possible. A source revision requires an authoritative update time and revision identifier. Unorderable revisions and cancellation stubs missing those fields are held pending positive evidence. Provider errors and exhausted page budgets report partial coverage. Provider outages and arbitrary owner cron settings can exceed the latency target.

The ranked Morning Stack on Firestore uses the next upcoming time affected by a verified move. Once the original time passes, a replacement more than 24 hours away can enter the Stack if the matching Pulse notice has not already been saved. The change keeps its source revision and original before-and-after details.

Run the following from an isolated checkout with a disposable PostgreSQL target and a loopback Firestore emulator. Both repositories must reopen the saved group and clear it after withdrawal. The standalone web application uses Firestore for Chat. Its browser check uses a synthetic owner session and the same web artifact layout as the container. The grouped view preserves detection order and shows each authorized revision once after observation, including either affected slot at the inclusive 14-day boundary.

```sh
pnpm --filter @assistant/web build
cp -R apps/web/.next/static apps/web/.next/standalone/apps/web/.next/
cp -R apps/web/public apps/web/.next/standalone/apps/web/
D2_LOCAL_CHROMIUM=/path/to/chromium pnpm test apps/agent/src/calendar-change-digest.test.ts \
  packages/persistence/src/calendar-change-digest.test.ts \
  packages/db/src/calendar-change-digest-154-migration.test.ts
```
