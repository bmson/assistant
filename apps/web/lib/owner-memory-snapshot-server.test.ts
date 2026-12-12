import { beforeEach, describe, expect, it, vi } from 'vitest';

const readerState = vi.hoisted(() => ({
  config: {
    RESTORE_REHEARSAL: false,
    PERSISTENCE_DRIVER: 'firestore',
    FIRESTORE_AGENT_ID: '11111111-1111-4111-8111-111111111111',
    GCP_PROJECT: 'fixture-project',
    ASSISTANT_WORKSPACE_ID: 'fixture-installation',
    FIRESTORE_DATABASE_ID: '(default)',
  },
  firestoreRead: vi.fn(),
  firestoreContext: vi.fn(),
  createStore: vi.fn(),
  validatePersistence: vi.fn(),
  firestoreTx: { kind: 'firestore-transaction' },
  firestoreStore: { db: { runTransaction: vi.fn() } },
}));

vi.mock('@assistant/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@assistant/config')>()),
  loadConfig: () => readerState.config,
  validateAgentPersistenceConfig: readerState.validatePersistence,
}));
vi.mock('@assistant/firestore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@assistant/firestore')>()),
  createInstallationStore: readerState.createStore,
  readFirestoreOwnerMemoryEditorSnapshot: readerState.firestoreRead,
  readFirestoreOwnerEditorIssuanceContext: readerState.firestoreContext,
}));

import { loadOwnerMemorySnapshot } from './server';

const ownerId = '11111111-1111-4111-8111-111111111111';
const memoryId = '22222222-2222-4222-8222-222222222222';
const snapshot = {
  memoryId,
  ownerId,
  content: 'Saved note',
  contentHash: 'a'.repeat(64),
  revision: 'b'.repeat(64),
  ownerCorrection: null,
  sourceLabel: 'Saved manual note',
  eligible: true,
};

beforeEach(() => {
  readerState.config.FIRESTORE_AGENT_ID = ownerId;
  readerState.firestoreRead.mockReset().mockResolvedValue(snapshot);
  readerState.firestoreContext.mockReset().mockResolvedValue(null);
  readerState.createStore.mockReset().mockReturnValue(readerState.firestoreStore);
  readerState.validatePersistence.mockReset().mockReturnValue([]);
  readerState.firestoreStore.db.runTransaction
    .mockReset()
    .mockImplementation((read) => read(readerState.firestoreTx));
  const globalCache = globalThis as typeof globalThis & { __assistantFirestoreStore?: unknown };
  delete globalCache.__assistantFirestoreStore;
});

describe('no-grant exact saved-note server reader', () => {
  it('reads Firestore inside one transaction with the exact validated installation owner', async () => {
    const result = await loadOwnerMemorySnapshot(ownerId, memoryId);

    expect(readerState.validatePersistence).toHaveBeenCalled();
    expect(readerState.createStore).toHaveBeenCalled();
    expect(readerState.firestoreStore.db.runTransaction).toHaveBeenCalledTimes(1);
    expect(readerState.firestoreRead).toHaveBeenCalledWith(
      readerState.firestoreStore,
      ownerId,
      memoryId,
      readerState.firestoreTx,
    );
    expect(readerState.firestoreContext).not.toHaveBeenCalled();
    expect(result).toEqual(snapshot);
  });

  it('fails unavailable on Firestore owner mismatch before opening a transaction', async () => {
    readerState.config.FIRESTORE_AGENT_ID = '33333333-3333-4333-8333-333333333333';

    await expect(loadOwnerMemorySnapshot(ownerId, memoryId)).rejects.toThrow(
      'Memory persistence is unavailable',
    );
    expect(readerState.firestoreStore.db.runTransaction).not.toHaveBeenCalled();
    expect(readerState.firestoreRead).not.toHaveBeenCalled();
  });
});
