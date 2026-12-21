import { randomUUID } from 'node:crypto';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { resetConfigForTest } from '@assistant/config';
import * as firestore from '@assistant/firestore';
import {
  createFirestoreExecutionPersistence,
  createInstallationStore,
  FirestorePulseRepository,
  FirestoreReminderRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  briefingCostReadLimit,
  catchUpCandidateWitness,
  momentReceiptId,
  pulseDeliveryReadLimit,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyRenewalReceiptName,
  weeklyRenewalSectionTitle,
  weeklyVehicleCandidateLimit,
} from '@assistant/persistence';
import { Timestamp } from '@google-cloud/firestore';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const emulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(host);

describe.skipIf(!emulator)('web task Activity in Firestore mode with PostgreSQL offline', () => {
  const installationId = `web-task-activity-${randomUUID()}`;
  const agentId = randomUUID();
  const taskId = randomUUID();
  const oldTaskId = randomUUID();
  const foreignTaskId = randomUUID();
  const store = createInstallationStore({
    projectId: 'demo-assistant-test',
    installationId,
    databaseId: '(default)',
  });
  let activity: typeof import('./task-activity.js');

  beforeAll(async () => {
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('DATABASE_URL', 'postgres://offline:offline@127.0.0.1:1/offline_test');
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"vertex","model":"activity-test","dimensions":1536,"revision":"1"}',
    );
    vi.stubEnv('LLM_PROVIDER', 'vertex');
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    resetConfigForTest();
    activity = await import('./task-activity.js');
    const now = new Date('2026-09-20T12:00:00Z');
    const task = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      agentId,
      type: 'root',
      status: 'done',
      title: 'Completed task',
      trust: 'owner',
      spentUsd: '0.25',
      budgetUsdLimit: '2.00',
      updatedAt: now,
      deadline: null,
      nextAction: '',
      progress: 'Finished safely.',
      progressPercent: 100,
      plan: { summary: 'A bounded plan' },
      state: { requestChecklist: { items: [] } },
      archivedAt: null,
      autonomyGrant: null,
      trigger: { payload: {} },
      ...overrides,
    });
    await Promise.all([
      store
        .doc('agents', agentId)
        .set({ id: agentId, name: 'Fixture owner', timezone: 'America/Los_Angeles' }),
      store.doc('tasks', taskId).set(task(taskId)),
      store
        .doc('tasks', oldTaskId)
        .set(task(oldTaskId, { updatedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })),
      store.doc('tasks', foreignTaskId).set(task(foreignTaskId, { agentId: randomUUID() })),
      store.doc('toolCalls', 'activity-tool').set({
        id: 'activity-tool',
        taskId,
        createdAt: new Date('2026-09-20T12:04:00Z'),
        finishedAt: new Date('2026-09-20T12:04:01Z'),
        toolName: 'calendar.list_events',
        step: 1,
        status: 'succeeded',
        decision: { riskTier: 'low', policyId: 'safe-read' },
        args: { range: 'today' },
        result: { events: [{ title: 'Meeting' }] },
        error: null,
      }),
      store.doc('modelCalls', 'activity-model').set({
        id: 'activity-model',
        taskId,
        createdAt: new Date('2026-09-20T12:03:00Z'),
        role: 'planner',
        model: 'vertex/test-model',
        costUsd: '0.01',
        latencyMs: 25,
      }),
      store.doc('approvals', 'activity-approval').set({
        id: 'activity-approval',
        taskId,
        requestedAt: new Date('2026-09-20T12:02:00Z'),
        status: 'approved',
        summary: 'Read calendar',
        shortCode: 'ABCD',
        resolvedVia: 'web',
        resolvedAt: new Date('2026-09-20T12:02:30Z'),
      }),
      store.doc('messages', 'activity-message').set({
        id: 'activity-message',
        taskId,
        createdAt: new Date('2026-09-20T12:01:00Z'),
        role: 'assistant',
        text: 'Task finished.',
      }),
      store.doc('files', 'activity-file').set({
        id: 'activity-file',
        taskId,
        createdAt: new Date('2026-09-20T12:05:00Z'),
        workspacePath: 'documents/summary.pdf',
        bytes: 512,
      }),
    ]);
  });

  afterAll(async () => {
    const { getFirestoreInstallationStore } = await import('./server.js');
    const cachedStore = getFirestoreInstallationStore();
    await cachedStore.db.recursiveDelete(cachedStore.root);
    await cachedStore.db.terminate();
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it('reads catch-up counts only from the visible canonical Firestore receipt in Activity', async () => {
    const now = new Date('2026-08-01T13:00:00Z');
    const asOf = new Date(+now + 1);
    const key = `sweep-recovery:${+now - 3_600_000}`;
    const counts = {
      candidates: 2,
      saved: 1,
      alreadyReported: 1,
      calendarOverlap: 0,
      sameMailThread: 0,
      digestLimit: 0,
    };
    const pulse = new FirestorePulseRepository(store);
    const result = await pulse.admitNotice({
      agentId,
      now,
      observationFence: await pulse.observationFence(agentId),
      pacing: { gapSince: now, windowSince: now, dailyCap: 0 },
      moment: { kind: 'sweep-recovery', key, summary: 'Scheduled checks resumed' },
      notice: {
        text: 'While I was away\n- Important mail · Synthetic notice',
        extraParts: [
          { type: 'data-card', data: { kind: 'proactive-alert', id: key } },
          catchUpCandidateWitness(key, now, counts),
        ],
      },
    });
    if (result.status !== 'persisted') throw new Error('Missing Firestore catch-up notice');
    expect((await activity.getActivityProactivePublications(asOf)).catchUpCandidates).toEqual(
      counts,
    );
    // Costs needs independent Morning, school and Calendar receipts alongside Pulse.
    // Activity already reads all deliveries, so it must not do this twice.
    const { readFirestoreProactivePublicationEvidence: read } = await import(
      './proactive-publication-evidence.js'
    );
    const saved = { kind: 'gift-ship-by', momentKey: 'ship-day', hasSavedNotice: true };
    const gap = { kind: 'break-coverage', momentKey: 'break-coverage:gap', hasSavedNotice: true };
    const notice = { kind: 'calendar-reconnect', momentKey: 'reconnect', hasSavedNotice: true };
    const noticeLabel = 'Calendar reconnect notices';
    const cards = vi
      .fn()
      .mockResolvedValueOnce({ morning: [saved], school: [gap], calendarReconnect: [notice] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ morning: [saved], school: null, calendarReconnect: [notice] })
      .mockResolvedValueOnce({ morning: null, school: [gap], calendarReconnect: null });
    const reader = vi.spyOn(firestore, 'firestoreSavedCostCardClaims').mockReturnValue(cards);
    try {
      const pulse = { kind: 'sweep-recovery', momentKey: key, hasSavedNotice: true };
      expect((await read(store, agentId, asOf, 'activity')).pulseClaims).toEqual([pulse]);
      expect(reader).not.toHaveBeenCalled();
      const costs = await read(store, agentId, asOf, 'costs');
      expect(cards).toHaveBeenCalledWith(agentId, asOf);
      expect(costs.pulseClaims).toEqual([pulse, saved, gap, notice]);
      expect(costs.missingKinds).not.toContain(noticeLabel);
      expect(
        proactivePublishingCostsView(costs.pulseClaims, costs.publications ?? []).byKind,
      ).toContainEqual({ label: noticeLabel, saved: 1, shared: 0, unknown: 1 });
      const partial = await read(store, agentId, asOf, 'costs');
      expect(partial.pulseClaims).toEqual([pulse]);
      expect(partial.missingKinds).toContain('Morning cards');
      expect(partial.missingKinds).toContain('School care cards');
      expect(partial.missingKinds).toContain(noticeLabel);
      expect(partial.publications).not.toBeNull();
      const noSchool = await read(store, agentId, asOf, 'costs');
      expect(noSchool.pulseClaims).toEqual([pulse, saved, notice]);
      expect(noSchool.missingKinds).toContain('School care cards');
      expect(noSchool.missingKinds).not.toContain('Morning cards');
      const noMorning = await read(store, agentId, asOf, 'costs');
      expect(noMorning.pulseClaims).toEqual([pulse, gap]);
      expect(noMorning.missingKinds).toContain('Morning cards');
      expect(noMorning.missingKinds).toContain(noticeLabel);
      expect(noMorning.missingKinds).not.toContain('School care cards');
      const full = Array.from({ length: pulseDeliveryReadLimit }, (_, index) => ({
        ...saved,
        momentKey: `ship-day-${index}`,
      }));
      cards
        .mockResolvedValueOnce({
          morning: full.slice(2),
          school: [gap],
          calendarReconnect: [notice],
        })
        .mockResolvedValueOnce({ morning: full, school: [] })
        .mockResolvedValueOnce({ morning: full.slice(1), school: [gap] });
      const atLimit = await read(store, agentId, asOf, 'costs');
      expect(atLimit.pulseClaims).toHaveLength(pulseDeliveryReadLimit);
      expect(atLimit.pulseClaims).toContainEqual(gap);
      expect(atLimit.pulseClaims).not.toContainEqual(notice);
      expect(atLimit.missingKinds).toContain(noticeLabel);
      const overflow = await read(store, agentId, asOf, 'costs');
      expect(overflow.pulseClaims).toEqual([pulse]);
      expect(overflow.missingKinds).toContain('Morning cards');
      expect(overflow.publications).toEqual(costs.publications);
      const schoolOverflow = await read(store, agentId, asOf, 'costs');
      expect(schoolOverflow.pulseClaims).toEqual([pulse, ...full.slice(1)]);
      expect(schoolOverflow.missingKinds).toContain('School care cards');
      expect(schoolOverflow.missingKinds).not.toContain('Morning cards');
    } finally {
      reader.mockRestore();
    }

    const message = store.doc('messages', result.messageId);
    const parts = (await message.get()).get('parts');
    const card = { type: 'data-card', data: { kind: 'proactive-alert', id: key } };
    for (const invalid of [
      catchUpCandidateWitness(key, now, { ...counts, candidates: 3 }),
      catchUpCandidateWitness(key, now, { ...counts, saved: 2, alreadyReported: 0 }),
      catchUpCandidateWitness(key, new Date(+now - 1), counts),
      catchUpCandidateWitness(key + '0', now, counts),
    ]) {
      await message.update({ parts: [card, invalid] });
      expect((await activity.getActivityProactivePublications(asOf)).catchUpCandidates).toBeNull();
    }
    await message.update({ parts });
    expect((await activity.getActivityProactivePublications(asOf)).catchUpCandidates).toEqual(
      counts,
    );
    await store.doc('messages', result.messageId).update({ hiddenAt: now });
    expect((await activity.getActivityProactivePublications(asOf)).catchUpCandidates).toBeNull();
  });

  it('joins bounded weekly evidence in Activity and Costs while preserving independent panels on overflow', async () => {
    const asOf = new Date('2026-07-17T12:00:00Z');
    const baseline = await firestore.firestoreBriefingPublicationEvidence(store, true)(
      agentId,
      asOf,
    );
    const gap = {
      kind: 'break-coverage',
      momentKey: `break-coverage:${'a'.repeat(64)}`,
      hasSavedNotice: true,
    };
    const publication = {
      kind: 'weekly-review' as const,
      publicationKey: 'weekly-review:synthetic',
      messageId: randomUUID(),
      taskId: randomUUID(),
      cardKeys: [gap.momentKey],
      noModelDispatch: true,
      canonicalPublication: true,
      taskDone: true,
      events: [],
      attempts: [],
    };
    const counts = { produced: 2, capacityHeld: 1 };
    const ordinary = Array.from({ length: pulseDeliveryReadLimit - 1 }, (_, i) => ({
      kind: 'gift-ship-by',
      momentKey: `ship-day-${i}`,
      hasSavedNotice: true,
    }));
    const briefings = vi.spyOn(firestore, 'firestoreBriefingPublicationEvidence').mockReturnValue(
      vi.fn().mockResolvedValue({
        ...baseline,
        publications: [publication],
        weeklyVehicleCandidates: counts,
        weeklyConflictCandidates: { produced: 3, capacityHeld: 3 },
      }),
    );
    const raw = vi
      .fn()
      .mockResolvedValueOnce([...ordinary.slice(1), gap])
      .mockResolvedValueOnce([...ordinary, gap])
      .mockResolvedValueOnce([...ordinary, { ...gap, momentKey: 'different' }])
      .mockResolvedValueOnce([{ ...gap, kind: 'school-day-change' }]);
    const ledger = vi.spyOn(firestore, 'firestoreSavedPulseDeliveryClaims').mockReturnValue(raw);
    const cards = vi.spyOn(firestore, 'firestoreSavedCostCardClaims').mockReturnValue(
      vi
        .fn()
        .mockResolvedValueOnce({ morning: ordinary, school: [gap] })
        .mockResolvedValueOnce({ morning: ordinary, school: [gap, gap] })
        .mockResolvedValueOnce({
          morning: ordinary,
          school: [{ ...gap, kind: 'school-day-change' }],
        }),
    );
    try {
      const atLimit = await activity.getActivityProactivePublications(asOf);
      expect(atLimit.deliveries).toMatchObject({
        delivered: pulseDeliveryReadLimit,
        recordOnly: 0,
      });
      expect(atLimit.deliveries?.byKind).toContainEqual({
        label: 'School break coverage',
        delivered: 1,
        recordOnly: 0,
      });
      expect(atLimit.weeklyVehicleCandidates).toEqual(counts);
      expect(atLimit.weeklyConflictCandidates).toEqual({ produced: 3, capacityHeld: 3 });
      // Activity also counts the review itself. Costs uses only its child in the card cohort.
      const extraParent = await activity.getActivityProactivePublications(asOf);
      expect(extraParent.deliveries).toBeNull();
      expect(extraParent.publishingCosts?.weeklyReviews.saved).toBe(1);
      expect(extraParent.weeklyVehicleCandidates).toEqual(counts);
      for (const reason of ['distinct overflow', 'conflicting kinds']) {
        const result = await activity.getActivityProactivePublications(asOf);
        expect(result.deliveries, reason).toBeNull();
        expect(result.publishingCosts, reason).toBeNull();
        expect(result.weeklyVehicleCandidates, reason).toEqual(counts);
        expect(result.weeklyConflictCandidates, reason).toEqual({ produced: 3, capacityHeld: 3 });
      }
      const { readFirestoreProactivePublicationEvidence: read } = await import(
        './proactive-publication-evidence.js'
      );
      const costs = await read(store, agentId, asOf, 'costs');
      expect(costs.pulseClaims).toEqual([...ordinary, gap]);
      expect(costs.missingKinds).not.toContain('School care cards');
      const rawOverflow = await read(store, agentId, asOf, 'costs');
      expect(rawOverflow.pulseClaims).toEqual(ordinary);
      expect(rawOverflow.missingKinds).toContain('School care cards');
      // The Costs page isolates view errors. Reject contradictory evidence
      // there without turning an optional read into a page-level failure.
      const conflict = await read(store, agentId, asOf, 'costs');
      expect(() =>
        proactivePublishingCostsView(conflict.pulseClaims, conflict.publications ?? []),
      ).toThrow('Conflicting Pulse kinds');
    } finally {
      cards.mockRestore();
      ledger.mockRestore();
      briefings.mockRestore();
    }
  });

  it('lists and opens owner-scoped Activity detail without touching PostgreSQL', async () => {
    const { getDb } = await import('./server.js');
    expect(() => getDb()).toThrow('PostgreSQL-backed web surface is unavailable');

    const current = await activity.listTaskActivity({ archived: false, filter: 'all' });
    expect(current.items.map((item) => item.id)).toContain(taskId);
    const detail = await activity.getTaskActivityDetail(taskId);
    expect(detail).toMatchObject({
      timezone: 'America/Los_Angeles',
      task: { id: taskId, title: 'Completed task', plan: { truncated: false } },
      toolCalls: [{ id: 'activity-tool', riskTier: 'low', policyId: 'safe-read' }],
      modelCalls: [{ id: 'activity-model', model: 'vertex/test-model' }],
      approvals: [{ id: 'activity-approval', status: 'approved' }],
      messages: [{ id: 'activity-message', text: 'Task finished.' }],
      files: [{ id: 'activity-file', workspacePath: 'documents/summary.pdf' }],
      actions: [{ id: 'activity-tool', completed: true }],
    });
    expect(await activity.getTaskActivityDetail(foreignTaskId)).toBeNull();
  });

  it('counts a Pulse occurrence once across recorded checks and reads only owned completed firings', async () => {
    const asOf = new Date('2026-09-21T00:00:00Z');
    const scheduleId = randomUUID();
    const key = momentReceiptId(agentId, 'synthetic-bill');
    const write = async (
      recordedAt: string,
      hold: 'another-pulse-card' | 'daily-cap' | 'kind-disabled' | null,
      options: {
        owner?: string;
        name?: string;
        key?: string;
        outcome?: 'saved' | 'invalid' | 'already-said';
      } = {},
    ) => {
      const id = randomUUID();
      const occurrence = `schedule:${scheduleId}:${recordedAt}`;
      await store.doc('tasks', id).set({
        id,
        agentId: options.owner ?? agentId,
        type: 'scheduled',
        status: 'done',
        trust: 'assistant',
        externalEventId: occurrence,
        parentTaskId: null,
        trigger: {
          source: 'schedule',
          externalEventId: occurrence,
          payload: {
            schedule: options.name ?? 'pulse',
            scheduleId,
            job: 'pulse.check',
            occurrenceId: occurrence,
          },
        },
        pulseActivity: {
          version: 1,
          recordedAt: new Date(recordedAt),
          candidates: [
            {
              key: options.key ?? key,
              kind: 'bill-due',
              hold,
              ...(options.outcome && { outcome: options.outcome }),
            },
          ],
        },
      });
      return id;
    };
    const ids = await Promise.all([
      write('2026-09-20T00:00:00Z', 'daily-cap'),
      write('2026-09-20T13:00:00Z', 'kind-disabled'),
      write('2026-09-20T14:00:00Z', null),
      write('2026-09-20T16:00:00Z', 'kind-disabled', { key: 'e'.repeat(64) }),
      write('2026-09-20T17:00:00Z', null, { key: 'f'.repeat(64), outcome: 'invalid' }),
      write('2026-09-20T18:00:00Z', 'daily-cap', { key: '1'.repeat(64) }),
      write('2026-09-20T19:00:00Z', null, { key: '1'.repeat(64), outcome: 'saved' }),
      write('2026-09-20T20:00:00Z', null, { key: '2'.repeat(64), outcome: 'already-said' }),
      write('2026-09-20T15:00:00Z', 'another-pulse-card', { key: 'd'.repeat(64) }),
      write('2026-09-21T00:00:00Z', 'daily-cap', { key: 'a'.repeat(64) }),
      write('2026-09-20T12:00:00Z', 'daily-cap', { name: 'unrelated', key: 'b'.repeat(64) }),
      write('2026-09-20T12:00:00Z', 'daily-cap', { owner: randomUUID(), key: 'c'.repeat(64) }),
    ]);
    const trip = store.doc('leaveTrips', agentId);
    try {
      const history = {
        generation: null,
        truncatedThroughMs: null,
        entries: [
          {
            momentKey: 'leave-by:' + 'c'.repeat(64) + ':' + 'e'.repeat(64),
            recordedAtMs: +asOf - 1,
            disposition: 'daily-cap',
          },
        ],
      };
      await trip.set({ agentId, leaveTripActivity: history });
      expect(await activity.getActivityLeaveByCandidates(asOf)).toEqual([
        {
          label: 'Leave-by alerts',
          produced: 1,
          held: [{ label: 'Daily Pulse limit', count: 1 }],
          invalid: 0,
          unresolved: 0,
        },
      ]);
      await trip.update({ leaveTripActivity: { ...history, truncatedThroughMs: +asOf - 2 } });
      expect(await activity.getActivityLeaveByCandidates(asOf)).toBeNull();
      await trip.update({
        leaveTripActivity: { ...history, entries: [...history.entries, ...history.entries] },
      });
      expect(await activity.getActivityLeaveByCandidates(asOf)).toBeNull();
      expect(await activity.getActivityPulseCandidates(asOf)).toEqual([
        {
          label: 'Bills due',
          produced: 5,
          invalid: 1,
          unresolved: 2,
          held: [{ label: 'Kind turned off', count: 1 }],
        },
      ]);
    } finally {
      await trip.delete();
      await Promise.all(ids.map((id) => store.doc('tasks', id).delete()));
    }
  });

  it('counts one saved reminder in Activity and separates its publication cost', async () => {
    const conversationId = randomUUID();
    const now = new Date();
    await store.doc('conversations', conversationId).set({
      id: conversationId,
      agentId,
      channel: 'chat',
      trust: 'owner',
      createdAt: now,
      updatedAt: now,
    });
    const reminder = await new FirestoreScheduleRepository(store).ensure({
      agentId,
      name: `reminder:${randomUUID()}`,
      cron: '* * * * *',
      enabled: true,
      nextRunAt: now,
      taskTemplate: {
        type: 'scheduled',
        job: 'reminder.notify',
        reminderKind: 'once',
        reminderText: 'Synthetic reminder',
        conversationId,
      },
    });
    const occurrenceId = `schedule:${reminder.id}:${now.toISOString()}`;
    const runtime = createFirestoreExecutionPersistence(store, agentId, {
      provider: 'synthetic',
      model: 'activity-test',
      revision: '1',
      dimensions: 1536,
    });
    const { task } = await runtime.tasks.createTask({
      agentId,
      type: 'scheduled',
      trust: 'assistant',
      title: 'Synthetic reminder',
      externalEventId: occurrenceId,
      trigger: {
        source: 'schedule',
        externalEventId: occurrenceId,
        payload: { job: 'reminder.notify', scheduleId: reminder.id, occurrenceId },
      },
    });
    const lease = await runtime.tasks.claim(task.id);
    if (!lease) throw new Error('Synthetic reminder task was not claimed');
    const delivery = {
      agentId,
      reminderId: reminder.id,
      occurrenceId,
      lease,
      message: {
        conversationId,
        taskId: task.id,
        role: 'assistant' as const,
        origin: 'assistant' as const,
        text: 'Synthetic reminder',
        parts: [
          {
            type: 'data-card',
            data: {
              id: `reminder-fired:${task.id}`,
              kind: 'proactive-alert',
              category: 'commitment',
              title: 'Synthetic reminder',
            },
          },
        ],
      },
    };
    const writer = new FirestoreReminderRepository(store);
    const saved = await writer.deliver(delivery);
    if (!saved) throw new Error('Synthetic reminder message was not saved');
    expect(await writer.deliver(delivery)).toBeNull();
    await runtime.costs.record({
      source: 'model',
      taskId: task.id,
      usd: 0.004,
      evidence: { basis: 'token_rate' },
      idempotencyKey: `activity-test:${task.id}`,
    });
    expect(await runtime.tasks.completeTask(lease, { status: 'done' })).toBe(true);

    const asOf = new Date(Date.now() + 1000);
    const report = await activity.getActivityProactivePublications(asOf);
    expect(report.deliveries).toMatchObject({
      delivered: 1,
      byKind: [{ label: 'Scheduled reminders', delivered: 1, recordOnly: 0 }],
    });
    expect(report.publishingCosts?.reminders).toMatchObject({
      saved: 1,
      known: 1,
      estimatedMicros: 4000,
    });
    expect(await activity.getActivityReminderPhoneOutcomes(asOf)).toEqual({
      saved: 1,
      acknowledged: 0,
      sleepWindowSkipped: 0,
      failedOrSkipped: 0,
      unknown: 1,
    });
    await store.doc('messages', saved).update({ hiddenAt: now });
    expect((await activity.getActivityProactivePublications(asOf)).deliveries?.delivered).toBe(0);
    expect(await activity.getActivityReminderPhoneOutcomes(asOf)).toMatchObject({ saved: 0 });

    const excess = store.db.batch();
    for (let index = 0; index < briefingCostReadLimit; index++)
      excess.create(store.doc('reminderDeliveries', `overflow-${index}`), { createdAt: now });
    await excess.commit();
    expect(await activity.getActivityProactivePublications(asOf)).toMatchObject({
      deliveries: { delivered: 0 },
      publishingCosts: { briefing: { saved: 0 } },
      scheduledCoverageUnavailable: true,
      missingPublicationKinds: ['Scheduled reminders'],
    });
    expect(await activity.getActivityReminderPhoneOutcomes(asOf)).toBeNull();
  });

  it('reports fully held vehicle reminders only for the saved weekly decision and occupied slots', async () => {
    const createdAt = new Date('2026-12-14T02:00:00Z');
    const asOf = new Date(+createdAt + 1);
    const id = randomUUID();
    const messageId = randomUUID();
    const conversationId = randomUUID();
    const scheduleId = randomUUID();
    const occurrenceId = `schedule:${scheduleId}:${createdAt.toISOString()}`;
    const week = '2026-12-14';
    const name = `weekly-review-v1:${agentId}`;
    const renewalKey = `renewal:weekly-t3:${'a'.repeat(64)}`;
    const receiptName = weeklyRenewalReceiptName(agentId, renewalKey);
    const message = store.doc('messages', messageId);
    const task = store.doc('tasks', id);
    const chat = store.doc('conversations', conversationId);
    const cursor = store.doc('maintenanceCursors', name);
    const renewal = store.doc('maintenanceCursors', receiptName);
    const parts = (size = 6, produced = 2) => [
      {
        type: 'data-card',
        data: {
          kind: 'briefing',
          review: 'weekly',
          id: `${name}:${week}`,
          timeZone: 'America/Los_Angeles',
          sections: [
            {
              type: 'attention',
              title: 'Week-ahead logistics',
              items: Array.from({ length: size }, (_, i) => ({
                title: `Synthetic conflict ${i}`,
                detail: 'Review both commitments.',
              })),
            },
            {
              type: 'upcoming',
              title: weeklyRenewalSectionTitle,
              items: [{ title: 'Synthetic renewal' }],
            },
          ],
        },
      },
      {
        type: 'data-weekly-review-publication',
        data: {
          taskId: id,
          occurrenceId,
          renewalKeys: [renewalKey],
          vehicleCandidates: { messageId, produced, selected: 0 },
        },
      },
    ];
    const read = () => activity.getActivityProactivePublications(asOf);
    const unavailable = async () => expect((await read()).weeklyVehicleCandidates).toBeNull();
    const decision = { name, updatedAt: createdAt, cursor: JSON.stringify({ week, messageId }) };
    try {
      await chat.create({ id: conversationId, agentId, channel: 'chat' });
      await task.create({
        id,
        agentId,
        type: 'scheduled',
        trust: 'assistant',
        status: 'done',
        externalEventId: occurrenceId,
        trigger: {
          source: 'schedule',
          externalEventId: occurrenceId,
          payload: {
            scheduleId,
            schedule: WEEKLY_REVIEW_SCHEDULE.name,
            job: WEEKLY_REVIEW_SCHEDULE.taskTemplate.job,
            occurrenceId,
          },
        },
      });
      await message.create({
        id: messageId,
        conversationId,
        taskId: id,
        origin: 'assistant',
        role: 'assistant',
        createdAt,
        parts: parts(),
      });
      await unavailable();
      await cursor.create(decision);
      await unavailable();
      await renewal.create({ name: receiptName, updatedAt: createdAt, cursor: messageId });
      const report = await read();
      expect(report.weeklyVehicleCandidates).toEqual({ produced: 2, capacityHeld: 2 });
      expect(report.deliveries?.byKind.map((row) => row.label)).not.toContain(
        'Vehicle maintenance',
      );
      await cursor.update({ cursor: JSON.stringify({ week, messageId: randomUUID() }) });
      await unavailable();
      await cursor.set(decision);
      for (const changed of [
        parts(5),
        parts(8),
        parts(6, weeklyVehicleCandidateLimit + 1),
        parts(6, 1.5),
      ]) {
        await message.update({ parts: changed });
        await unavailable();
      }
      await message.update({ parts: parts() });
      expect((await read()).weeklyVehicleCandidates).toEqual({ produced: 2, capacityHeld: 2 });
    } finally {
      await Promise.all([message, task, chat, cursor, renewal].map((ref) => ref.delete()));
    }
  });

  it('pages equal-time and nanosecond audit entries without loss or repeats', async () => {
    const id = randomUUID();
    const baseline = (await store.doc('tasks', taskId).get()).data();
    await store.doc('tasks', id).set({ ...baseline, id });
    await Promise.all(
      Array.from({ length: 121 }, (_, index) => {
        const key = `timeline-${String(index).padStart(3, '0')}`;
        return store.doc('toolCalls', key).set({
          id: key,
          taskId: id,
          createdAt: new Timestamp(1_790_000_000, index < 101 ? 0 : index),
          finishedAt: null,
          toolName: 'web.fetch',
          step: index,
          status: 'succeeded',
          decision: {},
          args: {},
          result: { ok: true },
          error: null,
        });
      }),
    );
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
      const page = await activity.getTaskActivityDetail(id, { pageSize: 25, cursor });
      if (!page) throw new Error('Missing timeline page');
      expect(page.toolCalls.length).toBeLessThanOrEqual(25);
      for (const row of page.toolCalls) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
      if (!page.hasMoreTimeline) break;
      if (!page.nextTimelineCursor) throw new Error('Missing timeline cursor');
      cursor = page.nextTimelineCursor;
    }
    expect(seen.size).toBe(121);
  });

  it('forwards the exact Activity pages and their owner forms and rejects other writes', async () => {
    const { proxy } = await import('../proxy.js');
    const request = (path: string, method = 'GET') =>
      proxy(new NextRequest(`http://localhost${path}`, { method }));
    for (const path of ['/tasks', `/tasks/${taskId}`]) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = request(path, method);
        expect(response.status).toBe(200);
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
      for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        expect(request(path, method).status).toBe(410);
      }
    }
    for (const path of ['/tasks/not-a-uuid', `/tasks/${taskId}/nested`]) {
      const response = request(path);
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('http://localhost/settings');
      expect(request(path, 'POST').status).toBe(410);
    }
  });

  it('archives, lists, restores, and bulk-archives through the owner activity commands', async () => {
    await activity.archiveTaskActivity(taskId);
    expect(
      (await activity.listTaskActivity({ archived: false, filter: 'all' })).items.some(
        (item) => item.id === taskId,
      ),
    ).toBe(false);
    expect(
      (await activity.listTaskActivity({ archived: true, filter: 'all' })).items.some(
        (item) => item.id === taskId,
      ),
    ).toBe(true);
    await activity.restoreTaskActivity(taskId);
    expect((await activity.getTaskActivityDetail(taskId))?.task.archivedAt).toBeNull();
    await activity.archiveOldTaskActivity();
    const archivedAt = (await store.doc('tasks', oldTaskId).get()).get('archivedAt');
    expect(archivedAt).toHaveProperty('toDate');
    expect(archivedAt.toDate()).toBeInstanceOf(Date);
  });
});
