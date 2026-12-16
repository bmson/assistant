import { createHash, randomUUID } from 'node:crypto';
import { Timestamp } from '@google-cloud/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirestoreBudgetCapsRepository } from './budget-caps.js';
import { FirestoreCostRepository } from './costs.js';
import type { InstallationStore } from './store.js';
import { disposeStore, emulatorStore, seedBudget } from './test-store.js';

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore atomic cost ledger', () => {
  let store: InstallationStore;
  let costs: FirestoreCostRepository;
  let now: Date;
  beforeEach(async () => {
    now = new Date('2026-09-30T23:59:00Z');
    store = emulatorStore(() => now);
    costs = new FirestoreCostRepository(store);
    await seedBudget(store);
  });
  afterEach(async () => {
    await disposeStore(store);
  });

  it('finishes a budget wake scan when a whole page has the same sub-millisecond timestamp', async () => {
    const agentId = randomUUID();
    const batch = store.db.batch();
    batch.set(store.doc('agents', agentId), { id: agentId });
    batch.set(store.doc('budgets', 'task_default'), { limitUsd: '2.00' });
    for (let n = 0; n < 101; n++) {
      const id = randomUUID();
      batch.set(store.doc('tasks', id), {
        id,
        agentId,
        status: 'waiting_budget',
        updatedAt: new Timestamp(100, 456_789_000),
      });
    }
    await batch.commit();
    const caps = new FirestoreBudgetCapsRepository(store);
    await caps.update(agentId, { daily: '3.00' });
    const cursor = store.doc('coordination', `budget-cap-wake:${agentId}`);
    expect((await cursor.get()).exists).toBe(true);
    expect(await caps.resumeWakes(agentId)).toEqual([]);
    expect((await cursor.get()).exists).toBe(false);
  });

  it('returns structured ceiling information for a denied reservation', async () => {
    const outcome = await costs.reserve({ source: 'model', estimatedUsd: 1.000001 });
    expect(outcome).toMatchObject({
      ok: false,
      budget: { scope: 'daily', nextAttemptMicros: 1_000_001 },
    });
  });

  it('never dispatches, reconciles, or cleans up an escrow as an ordinary reservation', async () => {
    const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.2 });
    if (!reservation.ok) throw new Error('Fixture failed to reserve');
    const ref = store.doc('costReservations', reservation.reservationId);
    await ref.update({
      reservationKind: 'escrow',
      createdAt: new Date(now.getTime() - 180 * 60_000),
    });
    expect(
      await costs.beginAttempt(reservation.reservationId, {
        provider: 'test',
        model: 'test',
        role: 'chat',
        requestDigest: 'a'.repeat(64),
        inputTokenEstimate: 1,
        outputTokenLimit: 1,
        reasoning: 'disabled',
      }),
    ).toBe(false);
    await costs.release(reservation.reservationId);
    await costs.reconcile(reservation.reservationId, { usd: 0.1 });
    await costs.releaseStale(120, 500);
    expect((await ref.get()).data()).toMatchObject({
      status: 'held',
      reservationKind: 'escrow',
      estimatedUsd: '0.200000',
    });
    expect((await costs.totals()).heldUsd).toBe(0.2);
  });

  it('atomically transfers escrow to one attempt under concurrent draws', async () => {
    const taskId = 'grant-task';
    await store.doc('tasks', taskId).set({ id: taskId, spentUsd: '0', budgetUsdLimit: '0.5' });
    const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.2, taskId });
    if (!reservation.ok) throw new Error('Fixture failed to reserve');
    const grantId = 'grant-one';
    const operationId = 'operation-one';
    const quote = {
      type: 'estimated-cost-approval',
      operationId,
      taskId,
      requestText: 'request',
      quoteId: 'quote',
      quoteVersion: 'v1',
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      nextAttemptMicros: 100_000,
      allowanceMicros: 200_000,
      recordedDailyMicros: 0,
      recordedMonthlyMicros: 0,
      totalHeldMicros: 500_000,
      eligibleHistoricalUnknownMicros: 400_000,
      pendingApprovalMicros: 200_000,
      dailyCeilingMicros: 1_000_000,
      monthlyCeilingMicros: 2_000_000,
      dailyProjectedGrossMicros: 700_000,
      monthlyProjectedGrossMicros: 700_000,
      complete: true,
      canApprove: true,
    };
    await store
      .doc('costReservations', reservation.reservationId)
      .update({ reservationKind: 'escrow', costGrantId: grantId });
    await store.doc('estimatedCostRequests', operationId).set({
      installationId: store.installationId,
      ownerId: 'owner',
      taskId,
      bindingDigest: 'binding',
      state: 'approved',
      quote,
    });
    await store.doc('estimatedCostGrants', grantId).set({
      operationId,
      quoteId: 'quote',
      escrowReservationId: reservation.reservationId,
      allowanceMicros: 200_000,
      consumedMicros: 0,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const receipt = {
      operationId,
      decisionId: 'decision',
      quoteId: 'quote',
      status: 'approved',
      allowanceMicros: 200_000,
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    };
    await store.doc('estimatedCostDecisions', 'decision').set({ operationId, receipt });
    const input = {
      actor: { installationId: store.installationId, ownerId: 'owner' },
      operationId,
      grantId,
      bindingDigest: 'binding',
      taskId,
      source: 'model' as const,
      estimatedMicros: 120_000,
      description: 'attempt',
    };
    const before = await costs.totals();
    const pendingOperationId = 'pending-other';
    await store.doc('estimatedCostRequests', pendingOperationId).set({
      operationId: pendingOperationId,
      installationId: store.installationId,
      ownerId: 'owner',
      taskId,
      state: 'pending',
      quote: { ...quote, operationId: pendingOperationId, quoteId: 'other-quote' },
    });
    const overview = () => costs.estimatedCostApprovalRepository().getOverview?.(input.actor);
    expect(await overview()).toMatchObject({
      ok: true,
      requests: [
        {
          status: 'pending',
          operationId: pendingOperationId,
          quote: { taskId, quoteId: 'other-quote' },
        },
      ],
      tracking: { pendingApprovalMicros: 200_000, totalHeldMicros: 200_000 },
    });
    expect(
      await costs.estimatedCostApprovalRepository().getOverview?.({
        ...input.actor,
        ownerId: 'other',
      }),
    ).toMatchObject({ ok: true, requests: [] });
    expect(
      await costs.estimatedCostApprovalRepository().getOverview?.({
        ...input.actor,
        installationId: 'other',
      }),
    ).toMatchObject({ ok: false, outcome: 'unavailable' });
    await store
      .doc('estimatedCostRequests', pendingOperationId)
      .update({ quote: { invalid: true } });
    expect(await overview()).toMatchObject({
      ok: true,
      requests: null,
      tracking: { pendingApprovalMicros: null, complete: false },
    });
    await store.doc('estimatedCostRequests', pendingOperationId).update({
      quote: {
        ...quote,
        operationId: pendingOperationId,
        quoteId: 'other-quote',
        expiresAt: new Date(now.getTime() - 1000).toISOString(),
      },
    });
    expect(await overview()).toMatchObject({
      ok: true,
      requests: [{ status: 'expired_or_needs_refresh', operationId: pendingOperationId }],
      tracking: { pendingApprovalMicros: 0 },
    });
    await store
      .doc('estimatedCostRequests', pendingOperationId)
      .update({ state: 'expired_or_needs_refresh' });
    expect(await overview()).toMatchObject({
      ok: true,
      requests: [{ status: 'expired_or_needs_refresh', operationId: pendingOperationId }],
      tracking: { pendingApprovalMicros: 0 },
    });
    await store.doc('estimatedCostRequests', pendingOperationId).update({
      state: 'pending',
      quote: { ...quote, operationId: pendingOperationId, quoteId: 'other-quote' },
    });
    await store
      .doc('budgetPeriods', `day:${now.toISOString().slice(0, 10)}`)
      .set({ spentMicros: 0 });
    await store
      .doc('budgetPeriods', `month:${now.toISOString().slice(0, 7)}`)
      .set({ spentMicros: 0 });
    await store.doc('estimatedCostRequests', operationId).update({ quote: { quoteId: 'other' } });
    expect(await costs.drawEstimatedCostGrant({ ...input, attemptId: 'attempt-one' })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    await store.doc('estimatedCostRequests', operationId).update({ quote });
    expect(await costs.readEstimatedCostRequest(input.actor, operationId)).toMatchObject({
      status: 'approved',
      operationId,
      quote,
    });
    expect((await costs.readEstimatedCostView(input.actor, operationId))?.tracking).toMatchObject({
      totalHeldMicros: 200_000,
      pendingApprovalMicros: 200_000,
      dailyPlannedExposureMicros: 400_000,
    });
    await costs.record({ source: 'model', usd: 0.01, taskId });
    expect((await costs.readEstimatedCostView(input.actor, operationId))?.tracking).toMatchObject({
      recordedDailyMicros: 10_000,
      totalHeldMicros: 200_000,
      pendingApprovalMicros: 200_000,
      dailyPlannedExposureMicros: 410_000,
    });
    await store.doc('estimatedCostRequests', pendingOperationId).update({ state: 'declined' });
    expect(await overview()).toMatchObject({
      ok: true,
      requests: [],
      tracking: { pendingApprovalMicros: 0, totalHeldMicros: 200_000 },
    });
    expect((await costs.readEstimatedCostView(input.actor, operationId))?.tracking).toMatchObject({
      pendingApprovalMicros: 0,
      dailyPlannedExposureMicros: 210_000,
    });
    expect(
      await costs.readEstimatedCostRequest({ ...input.actor, ownerId: 'other' }, operationId),
    ).toBeNull();
    expect(
      await costs.readEstimatedCostDecision(input.actor, { operationId, decisionId: 'decision' }),
    ).toEqual(receipt);
    expect(
      await costs.readEstimatedCostDecision(
        { ...input.actor, ownerId: 'other' },
        { operationId, decisionId: 'decision' },
      ),
    ).toBeNull();
    expect(
      await costs.readEstimatedCostDecision(input.actor, { operationId, decisionId: 'other' }),
    ).toBeNull();
    await store
      .doc('estimatedCostDecisions', 'decision')
      .update({ receipt: { ...receipt, operationId: 'other' } });
    await expect(
      costs.readEstimatedCostDecision(input.actor, { operationId, decisionId: 'decision' }),
    ).rejects.toThrow('Invalid stored');
    await store.doc('estimatedCostDecisions', 'decision').update({ receipt });
    const outcomes = await Promise.all([
      costs.drawEstimatedCostGrant({ ...input, attemptId: 'attempt-one' }),
      costs.drawEstimatedCostGrant({ ...input, attemptId: 'attempt-two' }),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([{ ok: false, reason: 'exhausted' }]);
    const success = outcomes.find((outcome) => outcome.ok);
    if (!success?.ok) throw new Error('Expected successful draw');
    expect(
      await costs.drawEstimatedCostGrant({ ...input, attemptId: success.reservationId }),
    ).toEqual(success);
    expect((await costs.totals()).heldUsd).toBe(before.heldUsd);
    expect((await store.doc('estimatedCostGrants', grantId).get()).get('consumedMicros')).toBe(
      120_000,
    );
    await expect(
      costs.drawEstimatedCostGrant({
        ...input,
        attemptId: success.reservationId,
        estimatedMicros: 1,
      }),
    ).rejects.toThrow('reused');
    expect(
      await costs.drawEstimatedCostGrant({
        ...input,
        actor: { ...input.actor, ownerId: 'other' },
        attemptId: 'other-attempt',
      }),
    ).toEqual({ ok: false, reason: 'unavailable' });
    await costs.reconcile(success.reservationId, { usd: 0.15 });
    expect((await store.doc('estimatedCostGrants', grantId).get()).get('consumedMicros')).toBe(
      150_000,
    );
    expect((await costs.totals()).heldUsd).toBeCloseTo(before.heldUsd - 0.15);
    const lowId = 'low-attempt';
    expect(
      await costs.drawEstimatedCostGrant({
        ...input,
        estimatedMicros: 30_000,
        attemptId: lowId,
      }),
    ).toEqual({ ok: true, reservationId: lowId });
    await costs.reconcile(lowId, { usd: 0.01 });
    expect((await store.doc('estimatedCostGrants', grantId).get()).get('consumedMicros')).toBe(
      180_000,
    );
    const unknownId = 'unknown-attempt';
    expect(
      await costs.drawEstimatedCostGrant({
        ...input,
        estimatedMicros: 10_000,
        attemptId: unknownId,
      }),
    ).toEqual({ ok: true, reservationId: unknownId });
    now = new Date(now.getTime() + 60_000);
    expect(await costs.readEstimatedCostRequest(input.actor, operationId)).toMatchObject({
      status: 'expired_or_needs_refresh',
    });
    expect(
      await costs.drawEstimatedCostGrant({ ...input, attemptId: success.reservationId }),
    ).toEqual({ ok: false, reason: 'expired' });
    await store.doc('costReservations', unknownId).update({ status: 'unknown' });
    expect(await costs.expireEstimatedCostGrant(grantId)).toBe(true);
    expect(await costs.expireEstimatedCostGrant(grantId)).toBe(false);
    expect((await store.doc('costReservations', unknownId).get()).get('status')).toBe('unknown');
    expect((await costs.totals()).heldUsd).toBeCloseTo(before.heldUsd - 0.19);
    const old = await costs.reserve({ source: 'model', estimatedUsd: 0.1 });
    if (!old.ok) throw new Error('Expected historical hold');
    await store.doc('costReservations', old.reservationId).update({ status: 'unknown' });
    const frozen = [{ reservationId: old.reservationId, estimatedMicros: 100_000 }];
    await store.doc('estimatedCostBaselines', store.installationId).set({
      installationId: store.installationId,
      ownerId: 'owner',
      rows: frozen,
      createdAt: now,
      digest: createHash('sha256').update(JSON.stringify(frozen)).digest('hex'),
    });
    expect((await costs.readEstimatedCostView(input.actor, operationId))?.tracking).toMatchObject({
      historicalUnknownMicros: 100_000,
      totalHeldMicros: 110_000,
    });
    await costs.reconcile(old.reservationId, { usd: 0.05 });
    expect((await costs.readEstimatedCostView(input.actor, operationId))?.tracking).toMatchObject({
      historicalUnknownMicros: 0,
      totalHeldMicros: 10_000,
    });
    const invalid = [{ reservationId: unknownId, estimatedMicros: 10_000 }];
    await store.doc('estimatedCostBaselines', store.installationId).update({
      rows: invalid,
      digest: createHash('sha256').update(JSON.stringify(invalid)).digest('hex'),
    });
    expect(
      (await costs.readEstimatedCostView(input.actor, operationId))?.tracking
        .historicalUnknownMicros,
    ).toBeNull();
  });

  it('closes only the selected expired parked request and replays the exact decline receipt', async () => {
    const taskId = 'parked-task';
    const operationId = 'parked-operation';
    const fingerprint = 'request-fingerprint';
    const quote = {
      type: 'estimated-cost-approval',
      operationId,
      taskId,
      requestText: 'request',
      quoteId: 'quote',
      quoteVersion: 'v1',
      expiresAt: new Date(now.getTime() - 1000).toISOString(),
      nextAttemptMicros: 100_000,
      allowanceMicros: 200_000,
      recordedDailyMicros: 0,
      recordedMonthlyMicros: 0,
      totalHeldMicros: 500_000,
      eligibleHistoricalUnknownMicros: 400_000,
      pendingApprovalMicros: 200_000,
      dailyCeilingMicros: 1_000_000,
      monthlyCeilingMicros: 2_000_000,
      dailyProjectedGrossMicros: 700_000,
      monthlyProjectedGrossMicros: 700_000,
      complete: true,
      canApprove: true,
    };
    const trigger = {
      payload: {
        chatAdmission: {
          protocol: 'owner-chat-v1',
          clientOperationId: operationId,
          requestHash: fingerprint,
        },
      },
    };
    await store.doc('tasks', taskId).set({
      id: taskId,
      agentId: 'owner',
      type: 'chat_turn',
      trust: 'owner',
      status: 'waiting_estimated_cost',
      trigger,
    });
    await store.doc('coordination', 'budget-holds').set({ heldMicros: 0 });
    await store.doc('tasks', 'other-task').set({
      id: 'other-task',
      agentId: 'owner',
      type: 'chat_turn',
      trust: 'owner',
      status: 'pending',
    });
    await store.doc('estimatedCostRequests', operationId).set({
      operationId,
      installationId: store.installationId,
      ownerId: 'owner',
      taskId,
      requestFingerprint: fingerprint,
      bindingDigest: 'binding',
      state: 'pending',
      quote,
      baseline: [],
    });
    const repo = costs.estimatedCostApprovalRepository();
    const actor = { installationId: store.installationId, ownerId: 'owner' };
    const decision = {
      operationId,
      quoteId: 'quote',
      quoteVersion: 'v1',
      decisionId: 'decline-one',
      decision: 'decline' as const,
    };
    expect(await repo.decide(actor, { ...decision, decision: 'approve' })).toMatchObject({
      ok: false,
      outcome: 'unavailable',
    });
    expect(await repo.decide({ ...actor, ownerId: 'other' }, decision)).toMatchObject({
      ok: false,
      outcome: 'not_found',
    });
    expect(
      await repo.decide(actor, { ...decision, decisionId: 'stale', quoteVersion: 'old' }),
    ).toMatchObject({ ok: true, receipt: { status: 'stale' } });
    const results = await Promise.all([
      repo.decide(actor, decision),
      repo.decide(actor, { ...decision, decisionId: 'decline-two' }),
    ]);
    const winner = results.find((result) => result.ok && result.receipt.status === 'declined');
    expect(winner?.ok).toBe(true);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
    if (!winner?.ok) throw new Error('Expected decline receipt');
    const replay = { ...decision, decisionId: winner.receipt.decisionId };
    expect(await repo.decide(actor, replay)).toEqual(winner);
    expect(
      await repo.getDecisionReceipt(actor, { operationId, decisionId: replay.decisionId }),
    ).toEqual(winner);
    expect((await store.doc('tasks', taskId).get()).get('status')).toBe('cancelled');
    expect((await store.doc('tasks', 'other-task').get()).get('status')).toBe('pending');
    expect((await store.collection('costReservations').get()).empty).toBe(true);
  });

  it('serializes competing reservations and never over-reserves the daily cap', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => costs.reserve({ source: 'model', estimatedUsd: 0.3 })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect((await costs.totals()).heldUsd).toBe(0.9);
  }, 30_000);

  it('persists half-micro event and reservation values using the shared rounded ledger value', async () => {
    const eventKey = `half-micro:${randomUUID()}`;
    await costs.record({ source: 'model', usd: 0.0000005, idempotencyKey: eventKey });
    const event = await store
      .collection('costEvents')
      .where('idempotencyKey', '==', eventKey)
      .get();
    expect(event.docs[0]?.get('usd')).toBe('0.000001');
    const reserved = await costs.reserve({
      source: 'model',
      estimatedUsd: 0.0000005,
      operationId: `half-reserve:${randomUUID()}`,
    });
    if (!reserved.ok) throw new Error('Fixture failed to reserve one rounded microdollar');
    expect(
      (await store.doc('costReservations', reserved.reservationId).get()).get('estimatedUsd'),
    ).toBe('0.000001');
    await costs.reconcile(reserved.reservationId, { usd: 0.0000005 });
    expect(
      (await store.doc('costReservations', reserved.reservationId).get()).get('actualUsd'),
    ).toBe('0.000001');
  });

  it('uses the shared numeric(10,6) boundary and rejects task-spend overflow atomically', async () => {
    const key = `boundary:${randomUUID()}`;
    await store.doc('tasks', 'idempotent-max-task').set({
      id: 'idempotent-max-task',
      spentUsd: '0',
      budgetUsdLimit: '9999.9999',
    });
    await store.doc('taskBudgetHolds', 'idempotent-max-task').set({ heldMicros: 0 });

    await store.doc('tasks', 'capacity-task').set({
      id: 'capacity-task',
      spentUsd: '9999.999999',
      budgetUsdLimit: '9999.9999',
    });
    await store.doc('taskBudgetHolds', 'capacity-task').set({ heldMicros: 0 });
    const capacity = await costs.reserve({
      source: 'model',
      estimatedUsd: 0.000001,
      taskId: 'capacity-task',
      critical: true,
      operationId: `capacity:${randomUUID()}`,
    });
    expect(capacity).toMatchObject({
      ok: false,
      reason: 'task ledger storage capacity cannot cover this reservation',
    });
    expect(
      await store.collection('costReservations').where('taskId', '==', 'capacity-task').get(),
    ).toMatchObject({ empty: true });
    const maxTaskInput = {
      source: 'model' as const,
      usd: 9_999.999999,
      taskId: 'idempotent-max-task',
      idempotencyKey: key,
      addToTaskSpend: true,
    };
    await costs.record(maxTaskInput);
    await costs.record(maxTaskInput);
    expect((await store.doc('tasks', 'idempotent-max-task').get()).get('spentUsd')).toBe(
      '9999.999999',
    );
    const maxRows = await store.collection('costEvents').where('idempotencyKey', '==', key).get();
    expect(maxRows.docs).toHaveLength(1);
    expect(maxRows.docs[0]?.get('usd')).toBe('9999.999999');

    await expect(costs.record({ source: 'model', usd: 10_000 })).rejects.toThrow('numeric(10,6)');
    await expect(costs.reserve({ source: 'model', estimatedUsd: 10_000 })).rejects.toThrow(
      'numeric(10,6)',
    );
    await store.doc('tasks', 'overflow-task').set({
      id: 'overflow-task',
      spentUsd: '9999.999998',
      budgetUsdLimit: '9999.9999',
    });
    await store.doc('taskBudgetHolds', 'overflow-task').set({ heldMicros: 0 });
    const priorEvents = await store
      .collection('costEvents')
      .where('taskId', '==', 'overflow-task')
      .get();
    await expect(
      costs.record({
        source: 'model',
        usd: 0.000002,
        taskId: 'overflow-task',
        idempotencyKey: `overflow:${randomUUID()}`,
        addToTaskSpend: true,
      }),
    ).rejects.toThrow('numeric(10,6)');
    const afterEvents = await store
      .collection('costEvents')
      .where('taskId', '==', 'overflow-task')
      .get();
    expect(afterEvents.size).toBe(priorEvents.size);
    expect((await store.doc('tasks', 'overflow-task').get()).get('spentUsd')).toBe('9999.999998');
  });

  it('deduplicates reservation retries and rejects conflicting reuse', async () => {
    const input = { source: 'model' as const, estimatedUsd: 0.1, operationId: 'call/one' };
    const results = await Promise.all([costs.reserve(input), costs.reserve(input)]);
    expect(results[0]).toEqual(results[1]);
    expect((await costs.totals()).heldUsd).toBe(0.1);
    await expect(costs.reserve({ ...input, estimatedUsd: 0.2 })).rejects.toThrow('different work');
    await costs.reconcile('call/one', { usd: 0.08 });
    expect((await costs.reserve(input)).ok).toBe(false);
  });

  it('settles once and commits the task spend with the global ledger', async () => {
    await store.doc('tasks', 'task').set({ id: 'task', spentUsd: '0', budgetUsdLimit: '0.2' });
    const reserved = await costs.reserve({ source: 'model', estimatedUsd: 0.1, taskId: 'task' });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) throw new Error('Fixture failed to reserve');
    await Promise.all([
      costs.reconcile(reserved.reservationId, {
        usd: 0.07,
        evidence: { basis: 'provider_reported', provider: 'openrouter', requestId: 'gen-1' },
      }),
      costs.reconcile(reserved.reservationId, {
        usd: 0.07,
        evidence: { basis: 'provider_reported', provider: 'openrouter', requestId: 'gen-1' },
      }),
    ]);
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0,
      dailySpentUsd: 0.07,
      monthlySpentUsd: 0.07,
    });
    expect((await store.doc('tasks', 'task').get()).get('spentUsd')).toBe('0.070000');
    expect((await store.collection('costEvents').get()).size).toBe(1);
    expect((await store.collection('costEvents').get()).docs[0]?.get('evidence')).toEqual({
      basis: 'provider_reported',
      provider: 'openrouter',
      requestId: 'gen-1',
    });
  });

  it('counts outstanding holds across day/month rollover and settles into the current period', async () => {
    const reserved = await costs.reserve({ source: 'model', estimatedUsd: 0.9 });
    if (!reserved.ok) throw new Error('Fixture failed to reserve');
    now = new Date('2026-10-01T00:01:00Z');
    expect((await costs.reserve({ source: 'model', estimatedUsd: 0.2 })).ok).toBe(false);
    await costs.reconcile(reserved.reservationId, { usd: 0.8 });
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0,
      dailySpentUsd: 0.8,
      monthlySpentUsd: 0.8,
    });
  });

  it('enforces a task cap and bounds the critical-reply allowance', async () => {
    await store.doc('tasks', 'task').set({ spentUsd: '0', budgetUsdLimit: '0.1' });
    expect((await costs.reserve({ source: 'model', estimatedUsd: 0.105, taskId: 'task' })).ok).toBe(
      false,
    );
    expect(
      (
        await costs.reserve({
          source: 'model',
          estimatedUsd: 0.105,
          taskId: 'task',
          critical: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (await costs.reserve({ source: 'model', estimatedUsd: 0.01, taskId: 'task', critical: true }))
        .ok,
    ).toBe(false);
  });
  it('rejects malformed persisted task caps before creating a reservation', async () => {
    for (const value of ['', '0x10', '1e2', '0.0000001', null]) {
      await store.doc('tasks', 'invalid-cap').set({ spentUsd: '0.000000', budgetUsdLimit: value });
      await expect(
        costs.reserve({ source: 'model', estimatedUsd: 0.1, taskId: 'invalid-cap' }),
      ).rejects.toThrow();
    }
    expect((await costs.totals()).heldUsd).toBe(0);
    expect((await store.collection('costReservations').get()).size).toBe(0);
  });

  it('release and settlement races converge without leaking or double-subtracting holds', async () => {
    const reserved = await costs.reserve({ source: 'embedding', estimatedUsd: 0.2 });
    if (!reserved.ok) throw new Error('Fixture failed to reserve');
    await Promise.all([
      costs.release(reserved.reservationId),
      costs.reconcile(reserved.reservationId, { usd: 0.15 }),
    ]);
    const totals = await costs.totals();
    expect(totals.heldUsd).toBe(0);
    expect([0, 0.15]).toContain(totals.dailySpentUsd);
  });

  it('cleans stale holds once and excludes a recently created hold', async () => {
    await costs.reserve({ source: 'model', estimatedUsd: 0.2 });
    now = new Date(now.getTime() + 121 * 60_000);
    await costs.reserve({ source: 'model', estimatedUsd: 0.1 });
    expect(await costs.releaseStale()).toEqual({ released: 1, markedUnknown: 0 });
    expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
    expect((await costs.totals()).heldUsd).toBe(0.1);
  });

  it('retains dispatched unknown usage before the TTL and accepts one late actual', async () => {
    await store
      .doc('tasks', 'terminal-task')
      .set({ id: 'terminal-task', spentUsd: '0', budgetUsdLimit: '1', status: 'done' });
    await store.doc('taskBudgetHolds', 'terminal-task').set({ heldMicros: 0 });
    const reserved = await costs.reserve({
      source: 'model',
      estimatedUsd: 0.4,
      taskId: 'terminal-task',
    });
    if (!reserved.ok) throw new Error('Fixture failed to reserve');
    const metadata = {
      provider: 'openrouter',
      model: 'fixture/model',
      role: 'draft',
      requestDigest: 'a'.repeat(64),
      inputTokenEstimate: 800,
      outputTokenLimit: 400,
      reasoning: 'enabled' as const,
    };
    expect(await costs.beginAttempt(reserved.reservationId, metadata)).toBe(true);
    expect(await costs.beginAttempt(reserved.reservationId, metadata)).toBe(false);
    await costs.markAttemptUnknown(reserved.reservationId, 'injected timeout', {
      requestId: 'generation-late',
    });
    now = new Date(now.getTime() + 121 * 60_000);
    expect(await costs.releaseStale(120, 500, 180)).toEqual({ released: 0, markedUnknown: 0 });
    expect((await costs.totals()).heldUsd).toBe(0.4);
    const reservationRef = store.doc('costReservations', reserved.reservationId);
    const taskRef = store.doc('tasks', 'terminal-task');
    const taskHoldsRef = store.doc('taskBudgetHolds', 'terminal-task');
    const reservationBeforeInvalid = (await reservationRef.get()).data();
    const taskBeforeInvalid = (await taskRef.get()).data();
    const taskHoldsBeforeInvalid = (await taskHoldsRef.get()).data();
    const eventsBeforeInvalid = await store
      .collection('costEvents')
      .where('reservationId', '==', reserved.reservationId)
      .get();
    const periodsBeforeInvalid = await store.collection('budgetPeriods').get();
    const totalsBeforeInvalid = await costs.totals();
    await expect(costs.reconcile(reserved.reservationId, { usd: 10_000 })).rejects.toThrow(
      'numeric(10,6)',
    );
    expect((await reservationRef.get()).data()).toEqual(reservationBeforeInvalid);
    expect((await taskRef.get()).data()).toEqual(taskBeforeInvalid);
    expect((await taskHoldsRef.get()).data()).toEqual(taskHoldsBeforeInvalid);
    const eventsAfterInvalid = await store
      .collection('costEvents')
      .where('reservationId', '==', reserved.reservationId)
      .get();
    expect(eventsAfterInvalid.docs.map((doc) => doc.data())).toEqual(
      eventsBeforeInvalid.docs.map((doc) => doc.data()),
    );
    const periodsAfterInvalid = await store.collection('budgetPeriods').get();
    expect(
      periodsAfterInvalid.docs
        .map((doc) => ({ id: doc.id, data: doc.data() }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      periodsBeforeInvalid.docs
        .map((doc) => ({ id: doc.id, data: doc.data() }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(await costs.totals()).toEqual(totalsBeforeInvalid);
    await costs.reconcile(reserved.reservationId, {
      usd: 0.17,
      evidence: {
        basis: 'provider_reported',
        provider: 'openrouter',
        requestId: 'generation-late',
      },
    });
    await costs.reconcile(reserved.reservationId, { usd: 0.17 });
    expect((await costs.totals()).heldUsd).toBe(0);
    expect((await costs.totals()).dailySpentUsd).toBe(0);
    expect((await store.doc('budgetPeriods', 'day:2026-09-30').get()).get('spentMicros')).toBe(
      170_000,
    );
    expect((await store.collection('costEvents').get()).size).toBe(1);
    expect(
      (await store.doc('costReservations', reserved.reservationId).get()).get('attemptMetadata'),
    ).toMatchObject({
      requestId: 'generation-late',
    });
  });

  const attemptMetadata = (id: string) => ({
    provider: 'synthetic',
    model: 'fixture/model',
    role: 'chat',
    requestDigest: createHash('sha256').update(id).digest('hex'),
    inputTokenEstimate: 100,
    outputTokenLimit: 200,
    reasoning: 'disabled' as const,
  });

  it('does not redirect a stale dispatch to a newer attempt on a failed task', async () => {
    const taskId = 'failed-task';
    const task = store.doc('tasks', taskId);
    await task.set({ status: 'running', spentUsd: '0', budgetUsdLimit: '1' });
    const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.4, taskId });
    if (!reservation.ok) throw new Error('Fixture failed to reserve');
    const id = reservation.reservationId;
    expect(await costs.beginAttempt(id, attemptMetadata(id))).toBe(true);
    await task.update({ status: 'failed' });
    const row = store.doc('costReservations', id);
    const stale = new Date(+now - 180 * 60_000);
    await store.doc('costReservations', 'wrong-document').set({
      id,
      status: 'dispatching',
      createdAt: stale,
      attemptStartedAt: stale,
    });

    now = new Date(+now + 60 * 60_000);
    const sweeps = [await costs.releaseStale(), await costs.releaseStale()];
    expect(sweeps).toEqual([
      { released: 0, markedUnknown: 0 },
      { released: 0, markedUnknown: 0 },
    ]);
    expect((await row.get()).get('status')).toBe('dispatching');
    expect((await costs.totals()).heldUsd).toBe(0.4);
    expect((await store.doc('taskBudgetHolds', taskId).get()).get('heldMicros')).toBe(400_000);
    expect((await store.collection('costEvents').get()).size).toBe(0);

    // Only a receipt for this attempt settles it. Replaying that receipt cannot charge twice.
    for (let i = 0; i < 2; i++) {
      await costs.reconcile(id, {
        usd: 0.25,
        evidence: { basis: 'provider_reported', requestId: 'fixture' },
      });
      expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
    }
    expect((await costs.totals()).heldUsd).toBe(0);
    expect((await task.get()).get('spentUsd')).toBe('0.250000');
    expect((await store.collection('costEvents').get()).size).toBe(1);
  });

  it.each(['held', 'dispatching', 'unknown'])(
    'rechecks the %s reservation identity after cleanup selected it',
    async (status) => {
      const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.4 });
      if (!reservation.ok) throw new Error('Fixture failed to reserve');
      const id = reservation.reservationId;
      const row = store.doc('costReservations', id);
      if (status !== 'held') expect(await costs.beginAttempt(id, attemptMetadata(id))).toBe(true);
      if (status === 'unknown') await costs.markAttemptUnknown(id, 'Synthetic missing usage');
      now = new Date(+now + 121 * 60_000);
      const run = store.db.runTransaction.bind(store.db);
      const spy = vi
        .spyOn(store.db, 'runTransaction')
        .mockImplementationOnce(async (callback, options) => {
          await row.update({ id: 'changed-after-selection' });
          return run(callback, options);
        });
      try {
        expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
      } finally {
        spy.mockRestore();
      }
      expect((await row.get()).data()).toMatchObject({ status, id: 'changed-after-selection' });
      expect((await costs.totals()).heldUsd).toBe(0.4);
      expect((await store.collection('costEvents').get()).size).toBe(0);
    },
  );

  it('rechecks the dispatch age inside the cleanup transaction at the exclusive cutoff', async () => {
    const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.4 });
    if (!reservation.ok) throw new Error('Fixture failed to reserve');
    const id = reservation.reservationId;
    const row = store.doc('costReservations', id);
    expect(await costs.beginAttempt(id, attemptMetadata(id))).toBe(true);
    now = new Date(+now + 121 * 60_000);
    const cutoff = new Date(+now - 120 * 60_000);
    const run = store.db.runTransaction.bind(store.db);
    const spy = vi
      .spyOn(store.db, 'runTransaction')
      .mockImplementationOnce(async (callback, options) => {
        await row.update({ attemptStartedAt: cutoff });
        return run(callback, options);
      });
    try {
      expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
    } finally {
      spy.mockRestore();
    }
    expect((await row.get()).get('status')).toBe('dispatching');
    expect((await costs.totals()).heldUsd).toBe(0.4);
    now = new Date(+now + 1);
    expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 1 });
    expect((await row.get()).get('status')).toBe('unknown');
    expect((await costs.totals()).heldUsd).toBe(0.4);
    expect((await store.collection('costEvents').get()).size).toBe(0);
  });

  it('settles a recorded terminal attempt at the default TTL while protecting a dispatch', async () => {
    const started = now.getTime();
    const terminal = await costs.reserve({ source: 'model', estimatedUsd: 0.4 });
    const inFlight = await costs.reserve({ source: 'model', estimatedUsd: 0.1 });
    if (!terminal.ok || !inFlight.ok) throw new Error('Fixture failed to reserve');
    expect(
      await costs.beginAttempt(terminal.reservationId, attemptMetadata(terminal.reservationId)),
    ).toBe(true);
    expect(
      await costs.beginAttempt(inFlight.reservationId, attemptMetadata(inFlight.reservationId)),
    ).toBe(true);
    await costs.markAttemptUnknown(
      terminal.reservationId,
      'Synthetic terminal response without usage',
    );

    now = new Date(started + 30 * 60_000 - 1);
    expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
    expect((await costs.totals()).heldUsd).toBe(0.5);
    now = new Date(started + 30 * 60_000);
    expect(await costs.releaseStale()).toEqual({
      released: 0,
      markedUnknown: 0,
      settledAtEstimate: 1,
    });
    expect(await costs.totals()).toMatchObject({ heldUsd: 0.1, dailySpentUsd: 0.4 });
    const events = await store.collection('costEvents').get();
    expect(events.size).toBe(1);
    expect(events.docs[0]?.data()).toMatchObject({
      reservationId: terminal.reservationId,
      usd: '0.400000',
      evidence: { basis: 'preflight_estimate', modelAttemptEstimate: 'usage_missing_after_ttl' },
    });
    const inFlightRow = await store.doc('costReservations', inFlight.reservationId).get();
    expect(inFlightRow.get('status')).toBe('dispatching');
  });

  it.each(['receipt first', 'estimate first', 'concurrent'] as const)(
    'preserves a delayed dispatch and reconciles it once with %s settlement',
    async (ordering) => {
      const started = now.getTime();
      const taskId = 'delayed-dispatch-task';
      const task = store.doc('tasks', taskId);
      await task.set({ spentUsd: '0', budgetUsdLimit: '1' });
      const reservation = await costs.reserve({ source: 'model', estimatedUsd: 0.4, taskId });
      if (!reservation.ok) throw new Error('Fixture failed to reserve');
      const id = reservation.reservationId;
      const row = store.doc('costReservations', id);
      const taskHolds = store.doc('taskBudgetHolds', taskId);
      const events = () => store.collection('costEvents').where('reservationId', '==', id).get();
      expect(await costs.beginAttempt(id, attemptMetadata(id))).toBe(true);

      for (const minutes of [60, 120]) {
        now = new Date(started + minutes * 60_000);
        expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 0 });
        expect((await row.get()).get('status')).toBe('dispatching');
        expect((await costs.totals()).heldUsd).toBe(0.4);
        expect((await taskHolds.get()).get('heldMicros')).toBe(400_000);
        expect((await events()).size).toBe(0);
      }

      now = new Date(started + 121 * 60_000);
      const sibling = await costs.reserve({ source: 'model', estimatedUsd: 0.1, taskId });
      expect(sibling.ok).toBe(true);
      expect(await costs.releaseStale()).toEqual({ released: 0, markedUnknown: 1 });
      expect((await row.get()).get('status')).toBe('unknown');
      expect((await costs.totals()).heldUsd).toBe(0.5);
      expect((await taskHolds.get()).get('heldMicros')).toBe(500_000);
      expect((await events()).size).toBe(0);

      now = new Date(started + 122 * 60_000);
      const receipt = {
        usd: 0.25,
        evidence: { basis: 'provider_reported' as const, requestId: 'synthetic-receipt' },
      };
      const reconcile = () => costs.reconcile(id, receipt);
      let estimateId: string | undefined;
      if (ordering === 'receipt first') {
        await reconcile();
      } else if (ordering === 'estimate first') {
        expect(await costs.releaseStale()).toMatchObject({ settledAtEstimate: 1 });
        const estimate = await events();
        expect(estimate.size).toBe(1);
        expect(estimate.docs[0]?.data()).toMatchObject({
          usd: '0.400000',
          evidence: {
            basis: 'preflight_estimate',
            modelAttemptEstimate: 'usage_missing_after_ttl',
          },
        });
        estimateId = estimate.docs[0]?.id;
      }
      await Promise.all([costs.releaseStale(), reconcile(), costs.releaseStale(), reconcile()]);

      const final = await events();
      expect(final.size).toBe(1);
      const event = final.docs[0];
      if (!event) throw new Error('Missing reconciled event');
      expect(event.data()).toMatchObject({ usd: '0.250000', evidence: receipt.evidence });
      if (estimateId) expect(event.id).toBe(estimateId);
      expect((await row.get()).data()).toMatchObject({
        status: 'reconciled',
        actualUsd: '0.250000',
      });
      expect((await task.get()).get('spentUsd')).toBe('0.250000');
      expect((await costs.totals()).heldUsd).toBe(0.1);
      expect((await taskHolds.get()).get('heldMicros')).toBe(100_000);

      const accountedAt = event.get('accountedAt') ?? event.get('createdAt');
      const day = accountedAt.toDate().toISOString().slice(0, 10);
      if (ordering === 'receipt first') expect(day).toBe('2026-09-30');
      else if (ordering === 'estimate first') expect(day).toBe('2026-10-01');
      else expect(['2026-09-30', '2026-10-01']).toContain(day);
      const winningPeriods = [`day:${day}`, `month:${day.slice(0, 7)}`];
      for (const period of ['day:2026-09-30', 'day:2026-10-01', 'month:2026-09', 'month:2026-10']) {
        const counter = await store.doc('budgetPeriods', period).get();
        expect(counter.get('spentMicros') ?? 0).toBe(winningPeriods.includes(period) ? 250_000 : 0);
      }
    },
  );

  it.each(['held', 'dispatching'] as const)(
    'resumes a stale %s scan past a protected first page without releasing protected funds',
    async (status) => {
      const pair = [];
      for (let i = 0; i < 2; i++) {
        const item = await costs.reserve({ source: 'model', estimatedUsd: 0.2 });
        if (!item.ok) throw new Error('Fixture failed to reserve');
        const id = item.reservationId;
        if (status === 'dispatching')
          expect(await costs.beginAttempt(id, attemptMetadata(id))).toBe(true);
        pair.push(store.doc('costReservations', id));
      }
      // Identical timestamps require the stored document key as a tie-breaker.
      const [protectedRow, eligible] = pair.sort((a, b) => (a.id < b.id ? -1 : 1));
      if (!protectedRow || !eligible) throw new Error('Missing synthetic reservations');
      if (status === 'held') await protectedRow.update({ reservationKind: 'escrow' });
      else await protectedRow.update({ createdAt: new Date(+now + 1) });
      const before = (await protectedRow.get()).data();
      now = new Date(+now + 121 * 60_000);
      expect(await costs.releaseStale(120, 1)).toEqual({ released: 0, markedUnknown: 0 });
      expect((await costs.totals()).heldUsd).toBe(0.4);
      const resumed = new FirestoreCostRepository(store);
      expect(await resumed.releaseStale(120, 1)).toEqual(
        status === 'held' ? { released: 1, markedUnknown: 0 } : { released: 0, markedUnknown: 1 },
      );
      expect((await protectedRow.get()).data()).toEqual(before);
      expect((await eligible.get()).get('status')).toBe(status === 'held' ? 'released' : 'unknown');
      expect((await costs.totals()).heldUsd).toBe(status === 'held' ? 0.2 : 0.4);
      if (status === 'held') {
        // Revisit earlier pages once the scan reaches the end.
        await protectedRow.update({ reservationKind: 'attempt' });
        expect(await resumed.releaseStale(120, 1)).toEqual({ released: 0, markedUnknown: 0 });
        expect(await resumed.releaseStale(120, 1)).toEqual({ released: 1, markedUnknown: 0 });
        expect((await costs.totals()).heldUsd).toBe(0);
      }
      expect((await store.collection('costEvents').get()).empty).toBe(true);
    },
  );

  it('resumes a bounded scan past protected attempts with identical dispatch times', async () => {
    const started = new Date(now.getTime() - 60 * 60_000);
    for (let i = 0; i < 5; i++) {
      const id = `protected-read-budget-${i}`;
      await store.doc('costReservations', id).set({
        id,
        source: 'external_api',
        status: 'unknown',
        createdAt: started,
        attemptStartedAt: started,
      });
    }
    const marker = store.doc('maintenanceCursors', 'unknown-model-estimate-scan');
    await costs.releaseStale(120, 1, 10);
    expect((await marker.get()).get('cursor')).toEqual(expect.any(String));
    await costs.releaseStale(120, 1, 10);
    expect((await marker.get()).get('cursor')).toBeNull();
    expect((await store.collection('costEvents').get()).empty).toBe(true);
  });

  it('settles a stale ordinary model estimate once and corrects its settlement period', async () => {
    const taskId = 'estimate-correction-task';
    await store.doc('tasks', taskId).set({ spentUsd: '0', budgetUsdLimit: '1' });
    const metadata = {
      provider: 'fixture',
      model: 'fixture/model',
      role: 'draft',
      requestDigest: 'a'.repeat(64),
      inputTokenEstimate: 100,
      outputTokenLimit: 100,
      reasoning: 'unknown' as const,
    };
    const protectedTool = await costs.reserve({ source: 'external_api', estimatedUsd: 0.05 });
    const protectedGrant = await costs.reserve({ source: 'model', estimatedUsd: 0.05 });
    const ordinary = await costs.reserve({ source: 'model', estimatedUsd: 0.8, taskId });
    if (!protectedTool.ok || !protectedGrant.ok || !ordinary.ok)
      throw new Error('Fixture failed to reserve');
    for (const item of [protectedTool, protectedGrant, ordinary]) {
      expect(await costs.beginAttempt(item.reservationId, metadata)).toBe(true);
      await costs.markAttemptUnknown(item.reservationId, 'Synthetic missing usage');
      now = new Date(now.getTime() + 1_000);
    }
    await store
      .doc('costReservations', protectedGrant.reservationId)
      .update({ costGrantId: 'protected' });
    now = new Date('2026-10-01T00:08:00Z');
    expect(await costs.releaseStale(120, 1, 10)).toEqual({ released: 0, markedUnknown: 0 });
    now = new Date('2026-10-01T00:10:00Z');
    const sweeps = await Promise.all([
      costs.releaseStale(120, 1, 10),
      costs.releaseStale(120, 1, 10),
    ]);
    expect(sweeps.reduce((sum, sweep) => sum + (sweep.settledAtEstimate ?? 0), 0)).toBe(1);
    const events = () =>
      store.collection('costEvents').where('reservationId', '==', ordinary.reservationId).get();
    const [estimate] = (await events()).docs;
    expect(estimate?.data()).toMatchObject({
      usd: '0.800000',
      evidence: { basis: 'preflight_estimate', modelAttemptEstimate: 'usage_missing_after_ttl' },
    });
    const row = store.doc('costReservations', ordinary.reservationId);
    expect((await row.get()).data()).toMatchObject({ status: 'reconciled', actualUsd: null });
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0.1,
      dailySpentUsd: 0.8,
      monthlySpentUsd: 0.8,
    });
    expect(await costs.reserve({ source: 'model', estimatedUsd: 0.100001 })).toMatchObject({
      ok: false,
      budget: { scope: 'daily' },
    });

    now = new Date('2026-11-01T00:10:00Z');
    await costs.reconcile(ordinary.reservationId, {
      usd: 0.2,
      evidence: { basis: 'preflight_estimate' },
    });
    expect((await row.get()).get('actualUsd')).toBeNull();
    const actual = {
      usd: 0.4,
      evidence: { basis: 'provider_reported' as const, requestId: 'late' },
    };
    await Promise.all([
      costs.reconcile(ordinary.reservationId, actual),
      costs.reconcile(ordinary.reservationId, actual),
    ]);
    const corrected = await events();
    expect(corrected.size).toBe(1);
    expect(corrected.docs[0]?.id).toBe(estimate?.id);
    expect(corrected.docs[0]?.data()).toMatchObject({ usd: '0.400000', evidence: actual.evidence });
    expect((await row.get()).get('actualUsd')).toBe('0.400000');
    expect((await store.doc('tasks', taskId).get()).get('spentUsd')).toBe('0.400000');
    expect((await store.doc('budgetPeriods', 'day:2026-10-01').get()).get('spentMicros')).toBe(
      400_000,
    );
    expect((await store.doc('budgetPeriods', 'month:2026-10').get()).get('spentMicros')).toBe(
      400_000,
    );
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0.1,
      dailySpentUsd: 0,
      monthlySpentUsd: 0,
    });
    for (const protectedRow of [protectedTool, protectedGrant])
      expect(
        (await store.doc('costReservations', protectedRow.reservationId).get()).get('status'),
      ).toBe('unknown');
  });

  it('does not count yesterday’s 400 ordinary unknown holds against today’s cap', async () => {
    const startedAt = new Date('2026-09-29T12:00:00Z');
    const write = store.db.batch();
    for (let index = 0; index < 400; index++) {
      write.set(store.doc('costReservations', `prior-${index}`), {
        status: 'unknown',
        source: 'model',
        reservationKind: 'attempt',
        createdAt: startedAt,
        attemptStartedAt: startedAt,
        estimatedUsd: '0.004000',
      });
    }
    write.set(store.doc('coordination', 'budget-holds'), { heldMicros: 1_600_000 });
    await write.commit();
    expect(await costs.totals()).toMatchObject({
      heldUsd: 1.6,
      dailyHeldUsd: 0,
      monthlyHeldUsd: 1.6,
    });
    expect(await costs.reserve({ source: 'model', estimatedUsd: 1 })).toMatchObject({ ok: true });
  });

  it('attributes an unpriced result to its attempt periods while preserving task exposure', async () => {
    now = new Date('2026-09-29T23:59:00Z');
    await store.doc('coordination', 'budget-policy').update({ monthlyLimitMicros: 1_000_000 });
    const taskId = 'uncertain-task';
    await store.doc('tasks', taskId).set({ spentUsd: '0', budgetUsdLimit: '1' });
    const oldInput = { source: 'model' as const, estimatedUsd: 0.9, taskId, operationId: 'old' };
    const old = await costs.reserve(oldInput);
    if (!old.ok) throw new Error('Fixture failed to reserve');
    await costs.beginAttempt(old.reservationId, {
      provider: 'fixture',
      model: 'fixture/model',
      role: 'draft',
      requestDigest: 'a'.repeat(64),
      inputTokenEstimate: 100,
      outputTokenLimit: 100,
      reasoning: 'unknown',
    });
    await costs.markAttemptUnknown(old.reservationId, 'provider returned unpriced', {
      outcome: 'unpriced_result',
      requestId: 'late-fixture',
    });
    const next = { source: 'model' as const, estimatedUsd: 0.2 };
    expect(await costs.reserve(next)).toMatchObject({ ok: false, budget: { scope: 'monthly' } });
    now = new Date('2026-09-30T00:01:00Z');
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0.9,
      dailyHeldUsd: 0,
      monthlyHeldUsd: 0.9,
    });
    expect(await costs.reserve(next)).toMatchObject({ ok: false, budget: { scope: 'monthly' } });
    now = new Date('2026-10-01T00:01:00Z');
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0.9,
      dailyHeldUsd: 0,
      monthlyHeldUsd: 0,
      dailySpentUsd: 0,
      monthlySpentUsd: 0,
    });
    expect(await costs.reserve({ ...next, taskId })).toMatchObject({
      ok: false,
      budget: { scope: 'task' },
    });
    expect(await costs.reserve(oldInput)).toMatchObject({ ok: false });
    expect(await costs.reserve(next)).toMatchObject({ ok: true });
    await costs.release(old.reservationId);
    expect((await store.doc('costReservations', old.reservationId).get()).data()).toMatchObject({
      status: 'unknown',
      attemptMetadata: { outcome: 'unpriced_result', requestId: 'late-fixture' },
    });
    const actual = {
      usd: 0.7,
      evidence: { basis: 'provider_reported' as const, requestId: 'late-fixture' },
    };
    await Promise.all([
      costs.reconcile(old.reservationId, actual),
      costs.reconcile(old.reservationId, actual),
    ]);
    expect(await costs.totals()).toMatchObject({
      heldUsd: 0.2,
      dailyHeldUsd: 0.2,
      monthlyHeldUsd: 0.2,
      dailySpentUsd: 0,
      monthlySpentUsd: 0,
    });
    expect((await store.doc('budgetPeriods', 'day:2026-09-29').get()).get('spentMicros')).toBe(
      700_000,
    );
    expect((await store.doc('budgetPeriods', 'month:2026-09').get()).get('spentMicros')).toBe(
      700_000,
    );
    expect((await store.doc('tasks', taskId).get()).get('spentUsd')).toBe('0.700000');
    expect(
      (await store.collection('costEvents').where('reservationId', '==', old.reservationId).get())
        .size,
    ).toBe(1);
  });

  it('admits new work with 418 prior unknown attempts while enforcing both current caps', async () => {
    now = new Date('2026-10-02T00:01:00Z');
    await seedBudget(store, 1, 1.05);
    const batch = store.db.batch();
    for (let index = 0; index < 418; index++) {
      const ago = new Date(index < 400 ? '2026-09-30T21:00:00Z' : '2026-10-01T21:00:00Z');
      batch.set(store.doc('costReservations', `legacy-attempt-${index}`), {
        id: `legacy-attempt-${index}`,
        source: 'model',
        status: 'unknown',
        createdAt: ago,
        attemptStartedAt: ago,
        estimatedUsd: '0.003000',
        unknownReason: 'provider returned without complete usage or authoritative cost',
      });
    }
    // A missing dispatch timestamp must still protect both current caps.
    batch.set(store.doc('costReservations', 'unknown-without-time'), {
      id: 'unknown-without-time',
      source: 'model',
      status: 'unknown',
      createdAt: new Date('2026-09-29T12:00:00Z'),
      estimatedUsd: '0.100000',
    });
    batch.set(store.doc('coordination', 'budget-holds'), { heldMicros: 1_354_000 });
    await batch.commit();
    expect(await costs.totals()).toMatchObject({
      heldUsd: 1.354,
      dailyHeldUsd: 0.1,
      monthlyHeldUsd: 0.154,
      dailySpentUsd: 0,
      monthlySpentUsd: 0,
    });
    expect(await costs.reserve({ source: 'model', estimatedUsd: 0.897 })).toMatchObject({
      ok: false,
      budget: { scope: 'monthly' },
    });
    await seedBudget(store, 1, 1.1);
    expect(await costs.reserve({ source: 'model', estimatedUsd: 0.901 })).toMatchObject({
      ok: false,
      budget: { scope: 'daily' },
    });
    expect(await costs.reserve({ source: 'model', estimatedUsd: 0.9 })).toMatchObject({ ok: true });
    expect(await costs.totals()).toMatchObject({
      heldUsd: 2.254,
      dailyHeldUsd: 1.0,
      monthlyHeldUsd: 1.054,
    });
  });

  it('fails closed without budget configuration and rejects invalid values', async () => {
    await store.doc('coordination', 'budget-policy').delete();
    await expect(costs.reserve({ source: 'model', estimatedUsd: 0.1 })).rejects.toThrow(
      'not been initialized',
    );
    await expect(costs.reserve({ source: 'model', estimatedUsd: NaN })).rejects.toThrow();
    await expect(costs.reserve({ source: 'model', estimatedUsd: 0.0000001 })).rejects.toThrow();
  });
});
