import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import {
  birthdayGiftPartType,
  birthdayGiftReceipt,
  briefingMessageKey,
  DAILY_BRIEFING,
} from '@assistant/persistence';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireOwner: vi.fn(), sqlCalls: vi.fn() }));
vi.mock('@/auth', () => ({ requireOwner: mocks.requireOwner }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/server', async () => {
  const actual = await vi.importActual<typeof import('@/lib/server')>('@/lib/server');
  return {
    ...actual,
    getDb: () => {
      mocks.sqlCalls();
      throw new Error('PostgreSQL must be offline for Firestore suggestion actions');
    },
  };
});

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);

describe.skipIf(!localEmulator)('Firestore web suggestion actions with PostgreSQL offline', () => {
  const installationId = `web-suggestions-${randomUUID()}`;
  const agentId = randomUUID();
  const conversationId = randomUUID();
  const acceptId = randomUUID();
  const laterId = randomUUID();
  const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
  let actions: typeof import('./actions.js');

  beforeAll(async () => {
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('DATABASE_URL', 'postgres://offline:offline@127.0.0.1:1/offline_test');
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"vertex","model":"fixture","dimensions":768,"revision":"1"}',
    );
    vi.stubEnv('LLM_PROVIDER', 'vertex');
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    resetConfigForTest();
    mocks.requireOwner.mockResolvedValue({});
    actions = await import('./actions.js');
    const suggestion = (id: string) => ({
      id,
      agentId,
      conversationId,
      origin: 'watch',
      proposedAction: 'Review this carefully.',
      status: 'pending',
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      snoozedUntil: null,
      acceptedTaskId: null,
    });
    await Promise.all([
      store.doc('agents', agentId).set({ id: agentId }),
      store.doc('conversations', conversationId).set({
        id: conversationId,
        agentId,
        channel: 'chat',
        archivedAt: null,
        isPrimary: true,
      }),
      store.doc('suggestions', acceptId).set(suggestion(acceptId)),
      store.doc('suggestions', laterId).set(suggestion(laterId)),
    ]);
  });

  afterAll(async () => {
    await store.db.recursiveDelete(store.root);
    await store.db.terminate();
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it('counts only exact dismissed suggestions from the saved Morning Briefing in Activity', async () => {
    const { getActivityPlanReviewDismissals } = await import('@/lib/task-activity');
    const now = new Date(Date.now() - 60_000);
    const taskId = randomUUID();
    const messageId = briefingMessageKey(taskId);
    const id = randomUUID();
    const giftId = randomUUID();
    const occurrenceId = `schedule:morning-fixture:${now.toISOString()}`;
    const handoffSource = `household-handoff:${'a'.repeat(64)}`;
    const reference = {
      contactId: randomUUID(),
      occasionId: randomUUID(),
      memoryId: randomUUID(),
      contentHash: 'b'.repeat(64),
      birthday: '2031-02-22',
      due: '2031-02-01',
    };
    const giftSource = birthdayGiftReceipt(agentId, reference);
    const linked = {
      type: 'suggestion',
      suggestionId: id,
      contextCard: { kind: 'proactive-alert', id: handoffSource },
    };
    const parts = [
      { type: 'data-card', data: { kind: 'briefing', id: `briefing-${taskId}`, timeZone: 'UTC' } },
      linked,
      { type: birthdayGiftPartType, data: reference },
      { type: 'suggestion', suggestionId: giftId, birthdayGiftPlan: true },
    ];
    const suggestion = (suggestionId: string, origin: string, sourceRef: string) => ({
      id: suggestionId,
      agentId,
      conversationId,
      origin,
      sourceRef,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(+now + 86_400_000),
      acceptedTaskId: null,
      snoozedUntil: null,
    });
    await Promise.all([
      store.doc('tasks', taskId).set({
        id: taskId,
        agentId,
        type: 'scheduled',
        trust: 'assistant',
        parentTaskId: null,
        externalEventId: occurrenceId,
        trigger: {
          source: 'schedule',
          externalEventId: occurrenceId,
          payload: {
            job: 'briefing.compose',
            schedule: DAILY_BRIEFING,
            scheduleId: 'morning-fixture',
            occurrenceId,
          },
        },
      }),
      store.doc('messages', messageId).set({
        id: messageId,
        taskId,
        conversationId,
        role: 'assistant',
        origin: 'assistant',
        createdAt: now,
        parts,
      }),
      store.doc('suggestions', id).set(suggestion(id, 'household_handoff', handoffSource)),
      store.doc('suggestions', giftId).set(suggestion(giftId, 'birthday_gift_plan', giftSource)),
      store
        .doc('maintenanceCursors', giftSource)
        .set({ name: giftSource, cursor: messageId, updatedAt: now }),
    ]);
    // This older publication has no saved rating proof. Its decisions still count.
    const ratings = { useful: 0, notUseful: 0, unverifiedRatings: 1 };
    const counts = (handoff: number, gift: number) => [
      { ...ratings, label: 'Household driving handoffs', eligible: 1, dismissed: handoff },
      { ...ratings, label: 'Birthday gift plans', eligible: 1, dismissed: gift },
    ];
    const read = async () =>
      (await getActivityPlanReviewDismissals(new Date(Date.now() + 1)))?.scheduledKinds;
    try {
      expect(await read()).toEqual(counts(0, 0));
      expect(await actions.decideSuggestionInline(id, 'dismissed')).toEqual({ ok: true });
      expect(await actions.decideSuggestionInline(id, 'dismissed')).toEqual({ ok: true });
      expect(await read()).toEqual(counts(1, 0));
      expect(await actions.decideSuggestionInline(giftId, 'dismissed')).toEqual({ ok: true });
      expect(await read()).toEqual(counts(1, 1));
      await store.doc('messages', messageId).update({ parts: [...parts, linked] });
      expect(await read()).toEqual([
        {
          ...ratings,
          unverifiedRatings: 0,
          label: 'Household driving handoffs',
          eligible: 0,
          dismissed: 0,
        },
        counts(1, 1)[1],
      ]);
      await store.doc('messages', messageId).update({ parts });
      await store.doc('maintenanceCursors', giftSource).update({ cursor: randomUUID() });
      expect(await read()).toEqual([
        counts(1, 1)[0],
        {
          ...ratings,
          unverifiedRatings: 0,
          label: 'Birthday gift plans',
          eligible: 0,
          dismissed: 0,
        },
      ]);
      expect(mocks.requireOwner).toHaveBeenCalled();
      expect(mocks.sqlCalls).not.toHaveBeenCalled();
    } finally {
      await Promise.all([
        store.doc('tasks', taskId).delete(),
        store.doc('messages', messageId).delete(),
        store.doc('suggestions', id).delete(),
        store.doc('suggestions', giftId).delete(),
        store.doc('maintenanceCursors', giftSource).delete(),
      ]);
    }
  });

  it('answers both web controls without touching PostgreSQL', async () => {
    const accepted = await actions.decideSuggestionInline(acceptId, 'accepted');
    expect(accepted.ok).toBe(true);
    expect(accepted.taskId).toBeTruthy();
    expect(await actions.decideSuggestionInline(acceptId, 'accepted')).toEqual(accepted);
    const snoozed = await actions.snoozeSuggestionInline(laterId);
    expect(snoozed.ok).toBe(true);
    expect(snoozed.snoozedUntil).toBeTruthy();
    expect((await store.collection('tasks').get()).size).toBe(1);
    expect(mocks.sqlCalls).not.toHaveBeenCalled();
  });
});
