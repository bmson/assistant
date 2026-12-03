import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { InstallationStore } from '@assistant/firestore';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

const collections = {
  chats: 'conversations',
  memories: 'memories',
  approvalPatternMemories: 'memories',
  people: 'contacts',
  documents: 'documents',
} as const;

const categories = ['chats', 'memories', 'approvalPatternMemories', 'people', 'documents'] as const;

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: z.string().regex(/^a12-qa-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
  runId: z.uuid(),
  agentId: z.uuid(),
  entries: z
    .array(
      z.strictObject({
        category: z.enum(categories),
        id: z.uuid(),
      }),
    )
    .nonempty(),
});

export type QaCleanupManifest = z.infer<typeof manifestSchema>;

export function openQaCleanupStore(installationId: string) {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (process.env.NODE_ENV === 'production' || !host || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(host)) {
    throw new Error('A12 cleanup preview requires disposable loopback Firestore.');
  }
  manifestSchema.shape.installationId.parse(installationId);
  return new InstallationStore(new Firestore({ projectId: 'demo-assistant-a12' }), installationId);
}

export async function previewQaCleanup(input: unknown) {
  const manifest = manifestSchema.parse(input);
  const keys = manifest.entries.map(({ category, id }) => `${collections[category]}/${id}`);
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate QA manifest record.');

  const store = openQaCleanupStore(manifest.installationId);
  try {
    return await store.db.runTransaction(
      async (tx) => {
        const candidates: Record<(typeof categories)[number], string[]> = {
          chats: [],
          memories: [],
          approvalPatternMemories: [],
          people: [],
          documents: [],
        };
        const unverified: QaCleanupManifest['entries'] = [];
        const sentinel = await tx.get(store.root);
        if (
          sentinel.get('a12QaRunId') !== manifest.runId ||
          sentinel.get('a12QaAgentId') !== manifest.agentId
        ) {
          throw new Error('A12 manifest does not match the disposable installation.');
        }
        const refs = manifest.entries.map(({ category, id }) =>
          store.doc(collections[category], id),
        );
        const rows = await tx.getAll(...refs);
        for (const [index, entry] of manifest.entries.entries()) {
          const row = rows[index];
          if (
            row?.get('id') === entry.id &&
            row.get(entry.category === 'people' ? 'a12QaFixture.agentId' : 'agentId') ===
              manifest.agentId &&
            row.get('a12QaFixture.runId') === manifest.runId &&
            row.get('a12QaFixture.category') === entry.category &&
            (entry.category !== 'chats' || row.get('isPrimary') === false)
          ) {
            candidates[entry.category].push(entry.id);
          } else {
            unverified.push(entry);
          }
        }
        return {
          mode: 'dry-run',
          candidates,
          unverified,
          historicalRecords: 'unverified',
        } as const;
      },
      { readOnly: true },
    );
  } finally {
    await store.db.terminate();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const manifestPath = process.argv[2];
    if (!manifestPath || process.argv.length !== 3) throw new Error('A manifest path is required.');
    const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
    console.log(JSON.stringify(await previewQaCleanup(manifest)));
  } catch {
    console.error('A12 preview failed. Check the manifest and disposable emulator target.');
    process.exitCode = 1;
  }
}
