import {
  type PulseNoticeInput,
  RENEWAL_DIGEST_SCHEDULE,
  RENEWAL_DIGEST_TEMPLATE_KEY,
  type RenewalDigestItem,
  renewalDigestMomentKey,
  renewalMomentKey,
} from '@assistant/persistence';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFirestoreMonthlyRenewalActivity } from './monthly-renewal-activity.js';
import { FirestorePulseRepository } from './pulse.js';
import type { InstallationStore } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

const agentId = 'fixture-owner';
const now = new Date('2026-03-01T09:00:00Z');
const scheduleId = 'monthly-schedule';
const execution = {
  taskId: 'monthly-task',
  occurrenceId: `schedule:${scheduleId}:${now.toISOString()}`,
  leaseToken: 'fixture-lease',
};
const lockedUntil = new Date(+now + 60_000);
const repeated: RenewalDigestItem = {
  text: 'Previously reported renewal',
  fence: {
    issuer: 'example.test',
    subscriptionReference: 'fixture-subscription',
    renewalDate: '2026-03-02',
    sourceId: 'synthetic-source',
    signalId: 'synthetic-signal',
    providerMessageId: 'synthetic-mail',
    revision: 'a'.repeat(64),
  },
};
const input: PulseNoticeInput = {
  agentId,
  now,
  taskId: execution.taskId,
  observationFence: null,
  pacing: {
    dailyCap: 6,
    gapSince: new Date(+now - 3_600_000),
    windowSince: new Date(+now - 86_400_000),
  },
  moment: { kind: 'renewal', key: renewalDigestMomentKey('UTC', now), summary: 'Monthly renewals' },
  notice: { text: 'Monthly renewals', extraParts: [] },
  renewalDigest: [repeated],
};

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('monthly renewal repeat evidence', () => {
  let store: InstallationStore;
  const task = () => store.doc('tasks', execution.taskId);
  const schedule = () => store.doc('schedules', scheduleId);
  const read = () => readFirestoreMonthlyRenewalActivity(store, agentId, new Date(+now + 1));
  const repeat = () =>
    new FirestorePulseRepository(
      store,
      async () => {
        throw new Error('An all-repeat batch must not read mail again');
      },
      execution,
    ).admitNotice(input);

  beforeEach(async () => {
    store = emulatorStore(() => now);
    await store.doc('agents', agentId).set({ id: agentId, timezone: 'UTC' });
    await schedule().set({
      ...RENEWAL_DIGEST_SCHEDULE,
      id: scheduleId,
      agentId,
      enabled: true,
      seedTemplateKey: RENEWAL_DIGEST_TEMPLATE_KEY,
      seedReviewRequired: false,
      lastRunAt: now,
      nextRunAt: new Date('2026-04-01T09:00:00Z'),
    });
    await task().set({
      id: execution.taskId,
      agentId,
      status: 'running',
      type: 'scheduled',
      trust: 'assistant',
      leaseToken: execution.leaseToken,
      lockedUntil,
      externalEventId: execution.occurrenceId,
      trigger: {
        source: 'schedule',
        externalEventId: execution.occurrenceId,
        payload: {
          scheduleId,
          occurrenceId: execution.occurrenceId,
          schedule: RENEWAL_DIGEST_SCHEDULE.name,
          job: RENEWAL_DIGEST_SCHEDULE.taskTemplate.job,
        },
      },
    });
    await store.doc('proactiveMoments', 'prior').set({
      id: 'prior',
      agentId,
      kind: 'renewal',
      momentKey: renewalMomentKey(agentId, repeated.fence),
      summary: 'Previous renewal',
      deliveredAt: new Date('2026-02-01T09:00:00Z'),
    });
  });
  afterEach(async () => disposeStore(store));

  it('records one repeat-only decision without saving a notice or accepting an empty decision', async () => {
    expect(await repeat()).toEqual({ status: 'already-said' });
    expect(await repeat()).toEqual({ status: 'already-said' });
    expect(await read()).toEqual({
      produced: 0,
      saved: 0,
      previouslyReported: 1,
      held: { sourceChanged: 0, permission: 0, dailyCap: 0, minGap: 0 },
    });
    expect((await store.collection('messages').get()).empty).toBe(true);
    expect((await store.collection('proactiveMoments').get()).size).toBe(1);
    await task().update({ 'monthlyRenewalActivity.previouslyReported': 0 });
    expect(await read()).toBeNull();
  });

  it('does not retain repeats after revocation, on a stale lease or on a same-month replay', async () => {
    async function noDecision() {
      expect(await repeat()).toEqual({ status: 'already-said' });
      expect((await task().get()).get('monthlyRenewalActivity')).toBeUndefined();
    }
    await schedule().update({ enabled: false });
    await noDecision();
    await schedule().update({ enabled: true, agentId: 'another-owner' });
    await noDecision();
    await schedule().update({ agentId });
    await task().update({ leaseToken: 'new-lease' });
    await noDecision();
    await task().update({ leaseToken: execution.leaseToken, lockedUntil: now });
    await noDecision();
    await task().update({ lockedUntil });
    await store.doc('proactiveMoments', 'this-month').set({
      id: 'this-month',
      agentId,
      kind: 'renewal',
      momentKey: input.moment.key,
    });
    await noDecision();
  });

  it('keeps the unseen permission hold without exposing repeats after access ends', async () => {
    const pulse = new FirestorePulseRepository(
      store,
      async () => ({ status: 'permission-revoked' }),
      execution,
    );
    const unseen = { ...repeated, fence: { ...repeated.fence, subscriptionReference: 'unseen' } };
    expect(await pulse.admitNotice({ ...input, renewalDigest: [repeated, unseen] })).toEqual({
      status: 'permission-revoked',
    });
    expect(await read()).toEqual({
      produced: 1,
      saved: 0,
      previouslyReported: null,
      held: { sourceChanged: 0, permission: 1, dailyCap: 0, minGap: 0 },
    });
    expect((await task().get()).get('monthlyRenewalActivity.previouslyReported')).toBeUndefined();
  });
});
