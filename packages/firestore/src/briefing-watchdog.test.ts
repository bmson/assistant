import { randomUUID } from 'node:crypto';
import { briefingMessageKey } from '@assistant/persistence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFirestoreSavedBriefing } from './briefing-watchdog.js';
import type { InstallationStore } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore briefing receipt', () => {
  const agentId = randomUUID();
  const conversationId = randomUUID();
  const taskId = randomUUID();
  const canonicalId = briefingMessageKey(taskId);
  const legacyId = randomUUID();
  const createdAt = new Date('2026-12-14T15:45:00Z');
  let store: InstallationStore;

  beforeEach(async () => {
    store = emulatorStore();
    await store.doc('conversations', conversationId).set({ id: conversationId, agentId });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeStore(store);
  });

  async function save(id: string, role = 'assistant') {
    await store.doc('messages', id).set({
      id,
      taskId,
      conversationId,
      createdAt,
      role,
      origin: 'assistant',
      parts: [{ type: 'data-card', data: { kind: 'briefing', id: `briefing-${taskId}` } }],
    });
  }

  it('reads the canonical receipt, ignoring a non-briefing message for its task', async () => {
    await save(canonicalId);
    await save(legacyId, 'user');
    const receipt = { messageId: canonicalId, conversationId, createdAt };
    await expect(readFirestoreSavedBriefing(store, agentId, taskId)).resolves.toMatchObject(
      receipt,
    );
    await expect(
      readFirestoreSavedBriefing(store, agentId, taskId, canonicalId),
    ).resolves.toMatchObject(receipt);
    await expect(readFirestoreSavedBriefing(store, randomUUID(), taskId)).resolves.toBeNull();
  });

  it('returns no receipt for a missing publication or a mismatched expected ID', async () => {
    await expect(readFirestoreSavedBriefing(store, agentId, taskId)).resolves.toBeNull();
    await save(legacyId);
    await expect(
      readFirestoreSavedBriefing(store, agentId, taskId, canonicalId),
    ).resolves.toBeNull();
  });

  it('recovers one legacy receipt in the transactional publication lookup', async () => {
    await save(legacyId);
    await expect(
      store.db.runTransaction((tx) =>
        readFirestoreSavedBriefing(store, agentId, taskId, undefined, tx),
      ),
    ).resolves.toMatchObject({ messageId: legacyId });
  });

  it('does not credit a stale canonical read after the only receipt becomes legacy', async () => {
    await save(canonicalId);
    const canonical = store.doc('messages', canonicalId);
    const stale = await canonical.get();
    await canonical.delete();
    await save(legacyId);
    const doc = store.doc.bind(store);
    vi.spyOn(store, 'doc').mockImplementation((collection, id) =>
      collection === 'messages' && id === canonicalId ? canonical : doc(collection, id),
    );
    vi.spyOn(canonical, 'get').mockResolvedValue(stale);

    await expect(
      readFirestoreSavedBriefing(store, agentId, taskId, canonicalId),
    ).resolves.toBeNull();
    await expect(readFirestoreSavedBriefing(store, agentId, taskId)).resolves.toMatchObject({
      messageId: legacyId,
    });
  });

  it('does not report a missing receipt from a stale absent point read', async () => {
    const canonical = store.doc('messages', canonicalId);
    const absent = await canonical.get();
    await save(canonicalId);
    const doc = store.doc.bind(store);
    vi.spyOn(store, 'doc').mockImplementation((collection, id) =>
      collection === 'messages' && id === canonicalId ? canonical : doc(collection, id),
    );
    vi.spyOn(canonical, 'get').mockResolvedValue(absent);

    await expect(
      readFirestoreSavedBriefing(store, agentId, taskId, canonicalId),
    ).resolves.toMatchObject({ messageId: canonicalId });
  });

  it('rejects a canonical receipt with a legacy duplicate, including on a publication retry', async () => {
    await save(canonicalId);
    await save(legacyId);
    const ambiguity = 'Multiple saved messages for one briefing task';
    await expect(readFirestoreSavedBriefing(store, agentId, taskId, canonicalId)).rejects.toThrow(
      ambiguity,
    );
    await expect(
      store.db.runTransaction((tx) =>
        readFirestoreSavedBriefing(store, agentId, taskId, undefined, tx),
      ),
    ).rejects.toThrow(ambiguity);
    expect((await store.collection('messages').get()).size).toBe(2);
  });
});
