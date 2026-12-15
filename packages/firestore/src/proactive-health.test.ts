import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FirestoreProactiveHealthRepository } from './proactive-health.js';
import { encodeRecord, type InstallationStore } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

const HOUR = 3_600_000;

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore proactive health counts', () => {
  const agentId = randomUUID();
  const now = Date.now();
  const ago = (hours: number) => new Date(now - hours * HOUR);
  let store: InstallationStore;

  beforeEach(() => {
    store = emulatorStore();
  });

  afterEach(async () => {
    await disposeStore(store);
  });

  async function put(collection: string, row: Record<string, unknown>) {
    const id = randomUUID();
    await store.doc(collection, id).set(encodeRecord({ id, ...row }));
  }

  it("counts only the owner's recent pipeline activity", async () => {
    const eligible = { agentId, category: 'travel', importance: 2 };
    for (const hours of [2, 30, 200])
      await put('emailIngest', { ...eligible, createdAt: ago(hours), extractedAt: null });
    await put('emailIngest', { agentId: randomUUID(), createdAt: ago(1) });
    await put('emailIngest', { agentId, createdAt: ago(9), pipelineStage: 'message_persisted' });
    await put('emailIngest', { ...eligible, createdAt: ago(8), extractedAt: ago(1) });
    await put('proactiveMoments', { agentId, deliveredAt: ago(3) });
    await put('proactiveMoments', { agentId, deliveredAt: ago(48) });
    await put('proactivePings', { agentId, delivered: true, createdAt: ago(1) });
    await put('proactivePings', { agentId, delivered: false, createdAt: ago(1) });
    await put('proactivePings', { agentId, delivered: true, createdAt: ago(30) });
    for (const invalidatedAt of [null, ago(5)])
      await put('deviceTokens', {
        agentId,
        token: randomUUID(),
        environment: 'production',
        invalidatedAt,
        lastSeenAt: ago(1),
        createdAt: ago(10),
        updatedAt: ago(1),
      });

    const counts = await new FirestoreProactiveHealthRepository(store).counts(agentId, {
      since6h: ago(6),
      since24h: ago(24),
      since7d: ago(24 * 7),
    });
    expect(counts).toEqual({
      mailScored24h: 2,
      mailEligibleIntake24h: 2,
      mailExtractionCompleted24h: 1,
      mailExtraction24hState: 'processed',
      mailScored7d: 3,
      mailReceived7d: 4,
      mailProcessed7d: 1,
      mailAwaitingAdmissionOver6h7d: 1,
      mailPendingOver6h7d: 1,
      lastMailAt: ago(2),
      momentsDelivered24h: 1,
      pingsDelivered24h: 1,
      pingsHeld24h: 1,
      pushDevices: 1,
    });
  });

  it('measures mail arrival and extraction through the same inclusive observation time', async () => {
    const repository = new FirestoreProactiveHealthRepository(store);
    const next = new Date(now + 1);
    const add = (createdAt: Date, extractedAt: Date | null) =>
      put('emailIngest', { agentId, category: 'travel', importance: 2, createdAt, extractedAt });
    const read = (at: Date) =>
      repository.mailCounts(agentId, {
        since6h: new Date(+at - 6 * HOUR),
        since24h: new Date(+at - 24 * HOUR),
        since7d: new Date(+at - 168 * HOUR),
        until: at,
      });
    await add(next, null);
    expect.soft(await read(ago(0))).toMatchObject({
      mailReceived7d: 0,
      mailScored24h: 0,
      mailScored7d: 0,
      lastMailAt: null,
      mailExtraction24hState: 'no_eligible_mail',
    });

    await add(ago(10), next);
    await add(ago(8 * 24), next);
    expect(await read(ago(0))).toMatchObject({
      mailReceived7d: 1,
      mailScored24h: 1,
      mailScored7d: 1,
      lastMailAt: ago(10),
      mailEligibleIntake24h: 1,
      mailExtractionCompleted24h: 0,
      mailProcessed7d: 0,
      mailPendingOver6h7d: 1,
      mailExtraction24hState: 'stalled',
    });
    // Both completions count at the cutoff, including one from before the arrival window.
    expect(await read(next)).toMatchObject({
      mailReceived7d: 2,
      mailScored24h: 2,
      mailScored7d: 2,
      lastMailAt: next,
      mailEligibleIntake24h: 2,
      mailExtractionCompleted24h: 2,
      mailProcessed7d: 1,
      mailPendingOver6h7d: 0,
      mailExtraction24hState: 'processed',
    });
  });

  it('counts admitted automated mail even when no conversation message was needed', async () => {
    await put('emailIngest', {
      agentId,
      createdAt: ago(1),
      pipelineStage: 'message_persisted',
      ingestMode: 'direct',
      authenticated: true,
      scoreStatus: 'prepared',
      admittedSourceKind: 'automated_source',
      admittedSourceId: 'source',
      messagePersisted: false,
    });
    const counts = await new FirestoreProactiveHealthRepository(store).counts(agentId, {
      since6h: ago(6),
      since24h: ago(24),
      since7d: ago(168),
    });
    expect(counts).toMatchObject({ mailScored24h: 1, mailScored7d: 1 });
  });
});
