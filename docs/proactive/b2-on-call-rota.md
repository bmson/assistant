# B2 dedicated on-call rota

This default-off option reads primary and secondary duty and shift times from one dedicated Google calendar. The owner must be the calendar's data owner on the connected personal Google account. The primary calendar, ordinary Work calendars and calendars already assigned other purposes are ineligible. Work keeps its existing free/busy behavior. The rota is excluded from ordinary Agenda and household event details.

## Prepare a supported source

Use a secondary calendar containing only rota shifts and coverage markers. The reader supports timed Google Calendar default events with private extended properties. The Google Calendar desktop CSV/ICS import does not provide a way to set these API properties. A rota publisher that only exports titles, an unmarked subscription, and other provider formats are unsupported. The first slice does not detect roles from text.

A publisher or owner can use Google's documented [Events.import](https://developers.google.com/workspace/calendar/api/v3/reference/events/import) with the exact dedicated calendar ID. The [Apps Script advanced Calendar service](https://developers.google.com/apps-script/advanced/calendar) can call the same method as `Calendar.Events.import(resource, calendarId)` when enabled in the owner's script. This is a Google-side import the owner controls. Assistant's Calendar access stays read-only. Replace the sample timestamps, UIDs and timezone with the actual rota data. Use offset-aware timed events and set the Google calendar's IANA timezone.

A secondary shift resource looks like this:

```json
{
  "iCalUID": "synthetic-secondary-20261129@example.test",
  "summary": "Secondary duty",
  "start": { "dateTime": "2026-11-29T10:00:00-08:00" },
  "end": { "dateTime": "2026-11-29T18:00:00-08:00" },
  "extendedProperties": {
    "private": { "assistantRota": "shift-v1", "assistantRotaDuty": "secondary" }
  }
}
```

Use `primary` for a primary shift. The display title is optional for the reader. Google handles recurrence for timed instances. Update existing Google events by ID when shifting an occurrence and cancel the original occurrence in Google when withdrawn. Re-importing a duplicate as a new event is a new occurrence.

Use one coverage event for each week the publisher can attest as complete, including a week with zero shifts. Write or update its publication timestamp after the shifts and cancellations are current. This example covers one Pacific civil week:

```json
{
  "iCalUID": "synthetic-rota-coverage-20261123@example.test",
  "summary": "Verified rota coverage",
  "transparency": "transparent",
  "start": { "dateTime": "2026-11-23T00:00:00-08:00" },
  "end": { "dateTime": "2026-11-30T00:00:00-08:00" },
  "extendedProperties": {
    "private": {
      "assistantRota": "coverage-v1",
      "assistantRotaPublishedAt": "2026-11-22T17:55:00-08:00"
    }
  }
}
```

The coverage event must span the entire requested window, be confirmed, and have been published within the last eight days. Expired, overlapping covering markers, partial responses, and unavailable provider data cannot establish the absence of duty. A missing format marker or unrecognized shift metadata is unsupported. An empty set of shifts means no duty only with current complete coverage.

## Select, check, and clear

For local development or tests, enable `GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED` and `GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED`. On iPhone open **Google Calendar → Household calendar → On-call rota**, select the dedicated source, and confirm the named calendar and account. If two calendars have the same display name, the menu includes their IDs. Open the picker again to check the saved source. **Check next review week** reads the supported format and shows duty and times, unsupported input, unknown coverage, or a verified empty week. **Clear rota access** removes the setup without contacting Google and returns that source to Ignore.

The private weekly reader binds a result to the owner, personal account subject, OAuth connection, saved revision, exact calendar ID, requested period and expiry. It reads only role metadata, status, occurrence identity and start/end fields on that calendar. Before consuming a receipt, recheck it against the source. A cancellation or other changed occurrence invalidates the old result. The Sunday review checks the same permission revision at commit. The phone check and the weekly review consume the same reader. Verification uses synthetic provider responses and both local stores.

## Self-hosted opt-in

Use compatible web, agent and iPhone builds. Before enabling the installed option, qualify the serving and rollback readers and rehearse backup and restore against disposable data on the installation’s storage driver. Verify a saved rota and the ordinary choices on the same account and record after reopening. Verify that the rollback procedure removes rota access and preserves the ordinary choices. Use the [extended-purpose compatibility procedure](README.md#engineering-handoff--2026-11-19) as the starting point. Its confirmation covers different purposes.

Set these values for both web and agent after qualifying the rota. Docker Compose and the deployment script pass the same values to both processes.

```dotenv
GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED=true
GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED=true
GOOGLE_ON_CALL_ROTA_COMPATIBILITY_CONFIRMED=true
```

The phone needs a connected personal Google account. Keep both enablement and confirmation off until the serving and rollback path is qualified. New selections and duty reads are disabled during write pause or restore rehearsal. Turning off the rota flag stops selection and reading. With attribution and the compatible phone still available, a saved selection can be cleared even when the rota flag is off.

The saved purpose fits the existing choice record in PostgreSQL and Firestore. A strict predecessor leaves the record intact, excludes the rota, and refuses replacement writes while it is present. Clear the grant on the compatible build and verify the rota is off before starting older readers or restore tooling. OAuth token refresh and ordinary work free/busy are separate from this whole-installation rollback procedure. Portable restore retains the choice for review and invalidates its active confirmation. Keep rota disabled during raw restore, clear any restored active choice on the compatible build, then have the owner explicitly reconfirm the exact source.

[Household sharing](g4-household-consent.md) uses a separate G4 consent and recovery profile. The rota flags do not enable that profile or grant access to another adult’s calendars. When the sharing profile is available, the picker shows the calendar and visibility for each use and refreshes that status when reopened or brought to the foreground.

The ordinary Sunday review reads the selected rota for its owner-local week.
Secondary duty is informational. For primary duty, overlapping confirmed owner
care needs confirmation unless the plan independently says primary duty blocks
care. Confirmed camp still covers its saved interval. A complete empty rota is
quiet. Missing or expired coverage cannot establish availability. Publication
rechecks the provider, then fences the saved selection and expiry together with
the care plan. A provider change after its final read can only be observed on a
later read.
