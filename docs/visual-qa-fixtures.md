# Visual QA fixture lifecycle

The visual QA writers use an allocator-owned local PostgreSQL database. Each
run writes a private manifest under `/tmp/assistant-visual-qa-runs` before its
first database mutation. The manifest records the database allocator identity,
owner ID, fixture kind, exact row IDs, and a `visual-qa:<run-id>:` provenance
prefix. A normal owner database or remote database is rejected by the shared
target validator.

Writers do not remove prior rows before seeding. Cleanup is a separate,
reviewable operation and requires the same still-owned allocator target and
the printed run ID:

```sh
pnpm visual-qa:cleanup <run-id>
```

Run that command in the environment that holds the allocated target's URL,
token, and private target marker. The cleanup utility checks all three against
the database sentinel and run manifest before deleting anything.

The cleanup command deletes only the IDs in that run's manifest, after checking
the stored owner and fixture-specific markers again. Rows whose identity has
changed stop cleanup rather than being guessed at. It leaves the primary
conversation itself in place. The manifests and append-only event log record
planned, seeded, completed, failed, and cleaned states, so an interrupted run
can be reconciled later without broad table cleanup.

Synthetic QA messages use `channelMessageId` values beginning with
`visual-qa:`. Automatic history recall, conversation search, embedding
backfill, and segmentation exclude those tagged messages; ordinary owner rows
remain eligible. The QA writers do not invoke generation providers. This local
protection does not qualify a live service, production database, or external
provider workflow.

Run `pnpm exec tsx scripts/visual-qa/inventory-fixtures.ts` with the allocator
environment for the disposable PostgreSQL installation to get dry-run counts
of manifest-attributed chats, memories and people. The inventory reports counts
only and reports documents as untracked.

## Disposable Firestore cleanup preview

With a loopback Firestore emulator, run the preview against a synthetic version
1 manifest.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8789 pnpm exec tsx scripts/firestore-qa-cleanup-preview.ts /tmp/a12-manifest.json
```

Use a fresh installation named `a12-qa-<uuid>` in `demo-assistant-a12`. The
manifest contains `schemaVersion`, `installationId`, `runId`, `agentId`, and an
`entries` array of `category` and `id` pairs. The installation root must carry
the matching `a12QaRunId` and `a12QaAgentId`. Each fixture record must match the
listed ID and carry a matching `a12QaFixture` marker with `runId` and
`category`. Contacts also carry `agentId` in the marker because Firestore
contacts are scoped by installation. Other records carry `agentId` on the row.

The command returns exact IDs for synthetic chats, memories, approval-pattern
memories, people and documents. Listed records with missing or conflicting
provenance are reported as unverified. Records outside the manifest are
unverified historical data and are outside the preview's search scope. The
preview reads Firestore metadata in a read-only transaction and does not open
document files.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8789 pnpm exec vitest run --project scripts scripts/firestore-qa-cleanup-preview.emulator.test.ts
```

The rehearsal checks the source rows, including their update times, and the
document file before and after the preview. It reads a synthetic snapshot back
into a second installation with a separate file directory and verifies record
links and file hashes. This exercises a logical snapshot of the fixture data.
A historical production inventory, a managed backup restore and any production
purge require separate evidence.
