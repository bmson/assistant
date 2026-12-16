import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { FirestoreScheduleRepository } from '@assistant/firestore';
import { PULSE_SCHEDULE, pulseCompletionName } from '@assistant/persistence';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { getFirestoreInstallationStore, getMobileNoticingHealth } from './server';

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);
const owner = randomUUID();
let store: ReturnType<typeof getFirestoreInstallationStore> | undefined;

beforeAll(async () => {
  if (!localEmulator) return;
  vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
  vi.stubEnv('ASSISTANT_MODULES', 'google');
  vi.stubEnv('DATABASE_URL', 'postgres://offline:offline@127.0.0.1:1/offline_test');
  vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
  vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
  vi.stubEnv('ASSISTANT_WORKSPACE_ID', `noticing-${randomUUID()}`);
  vi.stubEnv('FIRESTORE_AGENT_ID', owner);
  resetConfigForTest();
  store = getFirestoreInstallationStore();
  await store.doc('agents', owner).set({ id: owner });
  await store.doc('coordination', 'budget-policy').set({
    dailyLimitMicros: 4_000_000,
    monthlyLimitMicros: 50_000_000,
    softPct: 80,
  });
  await store.doc('coordination', 'budget-holds').set({ heldMicros: 1_000_000 });
});

afterAll(async () => {
  if (store) {
    await store.db.recursiveDelete(store.root);
    await store.db.terminate();
  }
  vi.unstubAllEnvs();
  resetConfigForTest();
});

it.skipIf(!localEmulator)(
  'combines exact-quarter budget, mail and missing briefing evidence for one owner',
  async () => {
    const result = await getMobileNoticingHealth(owner);
    expect(result).toMatchObject({
      briefing: { state: 'missing', ok: false },
      dailyBudgetHolds: 'at_threshold',
      canaries: {
        pulse: { state: 'missing' },
        phoneCalendar: { state: 'not_configured' },
        weather: { state: 'not_configured' },
      },
      mailReceived7d: 0,
      healthy: false,
    });
    expect(result.warnings.join(' ')).toContain('exactly 25%');
    expect(result.warnings).toContain('Pulse schedule is missing.');
    await expect(getMobileNoticingHealth(randomUUID())).rejects.toThrow('one owner');

    if (!store) throw new Error('Firestore emulator store unavailable');
    const schedule = await new FirestoreScheduleRepository(store).ensure({
      name: PULSE_SCHEDULE,
      agentId: owner,
      enabled: true,
      cron: '*/20 * * * *',
      nextRunAt: null,
      taskTemplate: { type: 'scheduled', job: 'pulse.check' },
    });
    const completedAt = new Date();
    await store.doc('maintenanceCursors', pulseCompletionName(owner, schedule.id)).set({
      cursor: `firestore:${store.installationId}`,
      updatedAt: completedAt,
    });
    const quiet = await getMobileNoticingHealth(owner);
    expect(quiet.canaries.pulse).toEqual({ state: 'fresh', observedAt: completedAt.toISOString() });
    expect(quiet.momentsDelivered24h).toBe(0);
    expect(quiet.warnings).not.toContain('Pulse schedule is missing.');
  },
);

it.skipIf(!localEmulator)(
  'keeps readable fallback mail available and warns about missing scores',
  async () => {
    if (!store) throw new Error('Firestore emulator store unavailable');
    const id = randomUUID();
    const ref = store.doc('emailIngest', id);
    await ref.set({
      id,
      agentId: owner,
      createdAt: new Date(Date.now() - 60_000),
      pipelineStage: 'complete',
      ingestMode: 'forwarded',
      scoreStatus: 'unknown',
      scoreOutcome: 'fallback_committed_unknown',
      extractedAt: null,
    });
    try {
      const result = await getMobileNoticingHealth(owner);
      expect(result).toMatchObject({
        mailReceived7d: 1,
        mailScored7d: 1,
        mailScored24h: 0,
        healthy: false,
      });
      expect(result.warnings).toContain(
        'Scoring could not be confirmed for 1 available message in the last week.',
      );
      expect(result).not.toHaveProperty('mailUnconfirmedScores7d');
    } finally {
      await ref.delete();
    }
  },
);
