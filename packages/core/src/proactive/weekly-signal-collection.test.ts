import {
  type WeeklyAuditFact,
  type WeeklyAuditReport,
  type WeeklySignalAuditRepository,
  type WeeklySignalEvidence,
  weeklyAuditHash,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import { weeklyAuditWindow } from './weekly-signal-audit.js';
import { reduceCollectedWeeklySignals } from './weekly-signal-collection.js';

const auditWindow = weeklyAuditWindow(new Date('2026-11-02T09:00:00Z'), 'UTC');

const start = Date.parse('2026-10-28T20:00:00Z');
const momentKey = 'synthetic-lead';
const fact: WeeklyAuditFact = {
  key: 'occurrence',
  revision: 'current',
  startsAt: start,
  eligible: true,
  momentDigests: [weeklyAuditHash(momentKey)],
};
const calendar = {
  kind: 'calendar',
  at: start - 60 * 60_000,
  thru: start + 20 * 60_000,
  complete: true,
  facts: [fact],
} satisfies WeeklySignalEvidence;
type Pulse = Extract<WeeklySignalEvidence, { kind: 'pulse' }>;
const ticks = [40, 20].map((minutes): Pulse => {
  const slot = start - minutes * 60_000;
  return {
    kind: 'pulse',
    at: slot,
    slot,
    coverage: 'complete',
    held: false,
    observed: [fact],
    selected: [],
    eventLeadPreference: { state: 'off', observedThrough: slot, disabled: [] },
  };
});

async function reduce(evidence: Pulse[], deliveryAt?: number, family?: 'commitment') {
  const store: WeeklySignalAuditRepository = {
    authority: async () => null,
    file: async () => false,
    listReports: async () => [],
    receipts: async () =>
      deliveryAt === undefined
        ? []
        : [
            {
              momentId: 'moment',
              messageId: 'message',
              key: momentKey,
              deliveredAt: new Date(deliveryAt),
            },
          ],
  };
  const report: WeeklyAuditReport = {
    ...(family ? { family } : {}),
    scheduleId: '',
    grantRevision: '',
    scopeKey: 'fixture',
    startDate: '2026-10-26',
    endDate: '2026-11-02',
    timeZone: 'UTC',
    coverage: 'unavailable',
    eligible: 0,
    delivered: 0,
    quiet: 0,
    misses: 0,
    unresolved: 0,
    top: [],
  };
  if (!auditWindow) throw new Error('Invalid fixture week');
  await reduceCollectedWeeklySignals(
    store,
    'synthetic-owner',
    auditWindow,
    report,
    [family ? { ...calendar, kind: 'commitments' } : calendar, ...evidence],
    20,
  );
  return report;
}

it('requires supported and timely preference evidence in every slot', async () => {
  const [first, second] = ticks as [Pulse, Pulse];
  expect(await reduce(ticks)).toMatchObject({ quiet: 1, misses: 0 });
  for (const evidence of [
    [first],
    [first, { ...second, held: true, eventLeadPreference: undefined }],
    [
      first,
      {
        ...second,
        held: true,
        eventLeadPreference: { state: 'unknown', observedThrough: second.at, disabled: [] },
      },
    ],
    [
      first,
      { ...second, eventLeadPreference: { state: 'on', observedThrough: second.at, disabled: [] } },
    ],
    [
      first,
      { ...second, eventLeadPreference: { state: 'off', observedThrough: start, disabled: [] } },
    ],
    [
      first,
      {
        ...second,
        coverage: 'unknown',
        eventLeadPreference: {
          state: 'off',
          observedThrough: second.at,
          disabled: [{ key: fact.key, revision: 'old' }],
        },
      },
    ],
  ] satisfies Pulse[][]) {
    expect(await reduce(evidence)).toMatchObject({ quiet: 0, misses: 0, unresolved: 1 });
  }
  const admission: Pulse = {
    ...second,
    coverage: 'unknown',
    eventLeadPreference: {
      state: 'off',
      observedThrough: second.at,
      disabled: [{ key: fact.key, revision: fact.revision }],
    },
  };
  expect(await reduce([first, admission])).toMatchObject({ quiet: 1, misses: 0 });
});

it('gives a verified on-time notice precedence over uncertain preference evidence', async () => {
  const [first] = ticks as [Pulse, Pulse];
  const withDelivery: Pulse = {
    ...first,
    eventLeadPreference: undefined,
    delivery: { key: fact.key, revision: fact.revision, momentId: 'moment', messageId: 'message' },
  };
  expect(await reduce([withDelivery], first.at)).toMatchObject({ delivered: 1, unresolved: 0 });
  expect(await reduce([withDelivery], start)).toMatchObject({
    delivered: 0,
    misses: 0,
    unresolved: 1,
  });
});

it('bounds calendar delivery by the readback of that exact saved notice', async () => {
  const [first] = ticks as [Pulse, Pulse];
  const delivery = {
    key: fact.key,
    revision: fact.revision,
    momentId: 'moment',
    messageId: 'message',
  };
  const confirm = (observedThrough: number): Pulse => ({
    ...first,
    delivery,
    eventLeadPreference: { state: 'unknown', observedThrough, disabled: [] },
  });
  for (const at of [first.at, start - 1]) {
    expect(await reduce([confirm(at)], first.at)).toMatchObject({ delivered: 1, unresolved: 0 });
  }
  for (const at of [first.at - 1, start, start + 1]) {
    expect(await reduce([confirm(at)], first.at)).toMatchObject({
      delivered: 0,
      misses: 0,
      quiet: 0,
      unresolved: 1,
    });
  }

  const late = confirm(start);
  for (const unrelated of [
    { revision: 'previous' },
    { key: 'other-event' },
    { messageId: 'other-message' },
    { momentId: 'other-moment' },
  ]) {
    const timely = { ...confirm(first.at), delivery: { ...delivery, ...unrelated } };
    expect(await reduce([late, timely], first.at)).toMatchObject({ delivered: 0, unresolved: 1 });
  }
  const legacy = { ...late, eventLeadPreference: undefined };
  expect(await reduce([legacy, late], first.at)).toMatchObject({ delivered: 0, unresolved: 1 });
});

it('still requires a timely commitment readback even when a calendar observation exists', async () => {
  const [first] = ticks as [Pulse, Pulse];
  const tick: Pulse = {
    ...first,
    delivery: { key: fact.key, revision: fact.revision, momentId: 'moment', messageId: 'message' },
  };
  expect(await reduce([tick], first.at, 'commitment')).toMatchObject({
    delivered: 0,
    unresolved: 1,
  });
  const confirmed = { ...tick, commitmentPreference: first.eventLeadPreference };
  expect(await reduce([confirmed], first.at, 'commitment')).toMatchObject({
    delivered: 1,
    unresolved: 0,
  });
});
