import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { InstallationStore } from '@assistant/firestore';
import type { Timestamp } from '@google-cloud/firestore';
import { expect, it, vi } from 'vitest';
import { openQaCleanupStore, type QaCleanupManifest } from './firestore-qa-cleanup-preview.js';

const run = promisify(execFile);
const previewScript = fileURLToPath(new URL('./firestore-qa-cleanup-preview.ts', import.meta.url));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function snapshot(store: InstallationStore) {
  const sentinel = await store.root.get();
  const rows = [];
  for (const collection of await store.root.listCollections()) {
    for (const row of (await collection.get()).docs) {
      const { createdAt, ...fields } = row.data();
      rows.push({
        collection: collection.id,
        key: row.id,
        fields,
        createdAt: (createdAt as Timestamp).toDate().toISOString(),
        updateTime: row.updateTime,
      });
    }
  }
  return { sentinel: sentinel.data(), sentinelUpdateTime: sentinel.updateTime, rows };
}

async function files(directory: string) {
  return Promise.all(
    (await readdir(directory)).sort().map(async (name) => {
      const path = join(directory, name);
      const info = await stat(path);
      return {
        name,
        sha256: digest(await readFile(path)),
        mtime: info.mtimeMs,
        ctime: info.ctimeMs,
      };
    }),
  );
}

it.each(['https://assistant.example.invalid', '198.51.100.22:8080', undefined])(
  'refuses a missing or non-loopback emulator target (%s) before opening a store',
  (host) => {
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', host);
    try {
      expect(() => openQaCleanupStore(`a12-qa-${randomUUID()}`)).toThrow(/disposable loopback/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'previews exact attributed candidates without writes and restores the synthetic snapshot',
  async () => {
    const source = openQaCleanupStore(`a12-qa-${randomUUID()}`);
    const restored = openQaCleanupStore(`a12-qa-${randomUUID()}`);
    const scratch = await mkdtemp(join(tmpdir(), 'assistant-a12-rehearsal-'));
    try {
      const initialFiles = join(scratch, 'source-files');
      const restoredFiles = join(scratch, 'restored-files');
      await mkdir(initialFiles);
      await mkdir(restoredFiles);
      const runId = randomUUID();
      const agentId = randomUUID();
      const createdAt = new Date('2026-11-18T12:00:00.000Z');
      const batch = source.db.batch();
      batch.create(source.root, { a12QaRunId: runId, a12QaAgentId: agentId });
      const manifest: QaCleanupManifest = {
        schemaVersion: 1,
        installationId: source.installationId,
        runId,
        agentId,
        entries: [],
      };
      const expected: Record<QaCleanupManifest['entries'][number]['category'], string[]> = {
        chats: [],
        memories: [],
        approvalPatternMemories: [],
        people: [],
        documents: [],
      };
      const unverified: QaCleanupManifest['entries'] = [];

      const lookalikeFields = {
        chats: { isPrimary: false, title: 'Synthetic QA rehearsal' },
        memories: { content: 'Synthetic household note.' },
        approvalPatternMemories: { content: 'Synthetic household approval pattern.' },
        people: { name: 'Child A' },
        documents: { title: 'Synthetic household document' },
      };
      for (const [category, collection] of [
        ['chats', 'conversations'],
        ['chats', 'conversations'],
        ['memories', 'memories'],
        ['approvalPatternMemories', 'memories'],
        ['people', 'contacts'],
        ['documents', 'documents'],
      ] as const) {
        const id = randomUUID();
        const entry = { id, category };
        manifest.entries.push(entry);
        expected[category].push(id);
        const fields = {
          createdAt,
          ...(category === 'people' ? {} : { agentId }),
          ...lookalikeFields[category],
        };
        const a12QaFixture = { runId, category, agentId };
        batch.create(source.doc(collection, id), { ...fields, id, a12QaFixture });
        const ordinary = randomUUID();
        batch.create(source.doc(collection, ordinary), { ...fields, id: ordinary });
        // A copied marker outside the manifest is insufficient.
        const orphaned = randomUUID();
        batch.create(source.doc(collection, orphaned), { ...fields, id: orphaned, a12QaFixture });
        const ambiguous = { id: randomUUID(), category };
        manifest.entries.push(ambiguous);
        unverified.push(ambiguous);
        const ambiguousFields =
          category === 'chats'
            ? { isPrimary: true }
            : category === 'people'
              ? { a12QaFixture: { ...a12QaFixture, agentId: randomUUID() } }
              : category === 'approvalPatternMemories'
                ? { a12QaFixture: { ...a12QaFixture, category: 'memories' } }
                : { a12QaFixture: { ...a12QaFixture, runId: randomUUID() } };
        batch.create(source.doc(collection, ambiguous.id), {
          ...fields,
          id: ambiguous.id,
          a12QaFixture,
          ...ambiguousFields,
        });
      }

      const contactId = expected.people[0];
      const chatId = expected.chats[0];
      const approvalId = randomUUID();
      const documentId = expected.documents[0];
      const memoryId = expected.memories[0];
      const approvalMemoryId = expected.approvalPatternMemories[0];
      if (!contactId || !chatId || !documentId || !memoryId || !approvalMemoryId)
        throw new Error('Fixture candidates were not initialized.');
      const fileId = randomUUID();
      const fileName = 'synthetic-household.txt';
      const bytes = Buffer.from('Synthetic household document for A12.\n');
      const sha256 = digest(bytes);
      await writeFile(join(initialFiles, fileName), bytes);
      const messageId = randomUUID();
      const chunkId = randomUUID();
      batch.create(source.doc('messages', messageId), {
        id: messageId,
        agentId,
        createdAt,
        conversationId: chatId,
        content: 'Synthetic QA chat message.',
      });
      batch.create(source.doc('approvals', approvalId), {
        id: approvalId,
        agentId,
        createdAt,
        conversationId: chatId,
        status: 'approved',
      });
      batch.update(source.doc('memories', memoryId), {
        subjectContactId: contactId,
      });
      batch.update(source.doc('memories', approvalMemoryId), {
        source: `synthetic-approval:${approvalId}`,
      });
      batch.update(source.doc('documents', documentId), { fileId, sha256 });
      batch.create(source.doc('files', fileId), {
        id: fileId,
        agentId,
        createdAt,
        workspacePath: fileName,
        sha256,
      });
      batch.create(source.doc('documentChunks', chunkId), {
        id: chunkId,
        agentId,
        createdAt,
        documentId,
        text: bytes.toString(),
      });
      await batch.commit();

      const before = await snapshot(source);
      if (!before.sentinel) throw new Error('Fixture source sentinel was not found.');
      const beforeFiles = await files(initialFiles);
      const archivePath = join(scratch, 'pre-preview-snapshot.json');
      const archive = {
        sentinel: before.sentinel,
        rows: before.rows.map(({ collection, key, fields, createdAt }) => ({
          collection,
          key,
          fields,
          createdAt,
        })),
        files: [
          {
            name: fileName,
            bytes: (await readFile(join(initialFiles, fileName))).toString('base64'),
          },
        ],
      };
      await writeFile(archivePath, JSON.stringify(archive));
      const manifestPath = join(scratch, 'manifest.json');
      await writeFile(manifestPath, JSON.stringify(manifest));

      const preview = () =>
        run(process.execPath, ['--import', 'tsx', previewScript, manifestPath]).then(({ stdout }) =>
          JSON.parse(stdout),
        );
      const expectedPreview = {
        mode: 'dry-run',
        candidates: expected,
        unverified,
        historicalRecords: 'unverified',
      };
      expect(await preview()).toEqual(expectedPreview);
      expect(await snapshot(source)).toEqual(before);
      expect(await files(initialFiles)).toEqual(beforeFiles);

      expect((await restored.root.get()).exists).toBe(false);
      // Restore the archive captured from the source, independently of fixture builders.
      const saved: typeof archive = JSON.parse(await readFile(archivePath, 'utf8'));
      const restore = restored.db.batch();
      restore.create(restored.root, saved.sentinel);
      for (const row of saved.rows) {
        restore.create(restored.collection(row.collection).doc(row.key), {
          ...row.fields,
          createdAt: new Date(row.createdAt),
        });
      }
      await restore.commit();
      for (const file of saved.files) {
        await writeFile(join(restoredFiles, file.name), Buffer.from(file.bytes, 'base64'));
      }
      const readback = await snapshot(restored);
      expect(readback.sentinel).toEqual(before.sentinel);
      expect(
        readback.rows.map(({ collection, key, fields, createdAt }) => ({
          collection,
          key,
          fields,
          createdAt,
        })),
      ).toEqual(saved.rows);
      expect(readback.rows).toHaveLength(28);
      expect((await restored.doc('messages', messageId).get()).get('conversationId')).toBe(chatId);
      expect((await restored.doc('approvals', approvalId).get()).get('conversationId')).toBe(
        chatId,
      );
      expect((await restored.doc('memories', memoryId).get()).get('subjectContactId')).toBe(
        contactId,
      );
      expect((await restored.doc('memories', approvalMemoryId).get()).get('source')).toBe(
        `synthetic-approval:${approvalId}`,
      );
      expect((await restored.doc('documentChunks', chunkId).get()).get('documentId')).toBe(
        documentId,
      );
      const document = await restored.doc('documents', documentId).get();
      const file = await restored.doc('files', fileId).get();
      expect(document.get('fileId')).toBe(fileId);
      expect(document.get('sha256')).toBe(sha256);
      expect(file.get('sha256')).toBe(sha256);
      expect(digest(await readFile(join(restoredFiles, file.get('workspacePath'))))).toBe(sha256);

      await writeFile(
        manifestPath,
        JSON.stringify({ ...manifest, installationId: restored.installationId }),
      );
      expect(await preview()).toEqual(expectedPreview);
      await writeFile(manifestPath, JSON.stringify({ ...manifest, runId: randomUUID() }));
      await expect(preview()).rejects.toMatchObject({ code: 1 });
      console.log(
        JSON.stringify({
          candidates: Object.fromEntries(
            Object.entries(expected).map(([category, ids]) => [category, ids.length]),
          ),
          candidateIds: expected,
          listedUnverified: unverified.length,
          sourceRowsUnchanged: before.rows.length,
          sourceFilesUnchanged: beforeFiles.length,
          restoredRows: readback.rows.length,
          restoredDocumentSha256: sha256,
        }),
      );
    } finally {
      await Promise.all([
        source.db.terminate(),
        restored.db.terminate(),
        rm(scratch, { recursive: true }),
      ]);
    }
  },
  30_000,
);
