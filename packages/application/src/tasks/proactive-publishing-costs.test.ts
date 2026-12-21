import {
  type BriefingCostPublication,
  briefingCostPublication,
  briefingModelNotDispatched,
  DAILY_BRIEFING,
  morningCalendarBirthdayKey,
  pulseDeliveryReadLimit,
  savedScheduledPublicationClaims,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import { proactivePublishingCostsView } from './proactive-publishing-costs.js';
import { savedPulseDeliveriesView } from './pulse-deliveries.js';

const publication: BriefingCostPublication = {
  kind: 'morning-briefing',
  publicationKey: 'briefing:task',
  messageId: 'briefing',
  taskId: 'task',
  cardKeys: ['delivery-today:fixture'],
  noModelDispatch: false,
  canonicalPublication: true,
  taskDone: true,
  events: [],
  attempts: [],
};

it('counts one saved briefing and keeps shared cards outside the cost denominator', () => {
  const event = {
    id: 'settled',
    reservationId: 'attempt',
    usd: '0.017000',
    evidence: { basis: 'provider_reported' as const },
  };
  const saved = {
    ...publication,
    events: [event, event],
    attempts: [{ id: 'attempt', status: 'reconciled', attemptStartedAt: new Date() }],
  };
  const shipment = {
    kind: 'delivery-today',
    momentKey: 'delivery-today:fixture',
    hasSavedNotice: true,
  };
  expect(proactivePublishingCostsView([shipment, shipment], [saved, saved])).toMatchObject({
    briefing: { saved: 1, known: 1, reportedMicros: 17_000 },
    byKind: [{ label: 'Delivery expected today', saved: 1, shared: 1, unknown: 0 }],
  });
});

it('counts ranked Calendar birthdays only from the exact saved source', () => {
  const owner = 'fixture-owner';
  const task = {
    id: 'task',
    agentId: owner,
    createdAt: new Date('2026-11-26T15:45:00Z'),
    type: 'scheduled',
    trust: 'assistant',
    status: 'done',
    externalEventId: 'schedule:fixture:2026-11-26T15:45:00.000Z',
    parentTaskId: null,
    trigger: {
      source: 'schedule',
      payload: { job: 'briefing.compose', schedule: DAILY_BRIEFING, scheduleId: 'fixture' },
    },
  };
  const source = { calendarId: 'synthetic-calendar', eventId: 'birthday', start: '2026-11-26' };
  const key = morningCalendarBirthdayKey(source);
  const birthdayCard = (id: string, birthdaySource: typeof source) => ({
    type: 'data-card',
    data: { kind: 'proactive-alert', category: 'occasion', id, birthdaySource },
  });
  const mismatched = { ...source, eventId: 'different-birthday' };
  const outsideStack = { ...source, eventId: 'supporting-birthday' };
  const message = {
    id: 'briefing:task',
    taskId: task.id,
    role: 'assistant',
    origin: 'assistant',
    hiddenAt: null,
    channelMessageId: null,
    parts: [
      {
        type: 'data-card',
        data: {
          kind: 'briefing',
          id: 'briefing-task',
          morningStackCount: 2,
          timeZone: 'America/Los_Angeles',
        },
      },
      birthdayCard(key, source),
      birthdayCard(morningCalendarBirthdayKey(mismatched), source),
      birthdayCard(morningCalendarBirthdayKey(outsideStack), outsideStack),
    ],
  };
  const saved = briefingCostPublication(message, task, owner);
  if (!saved) throw new Error('Missing morning publication');
  const verified = { ...saved, events: [], attempts: [] };
  expect(savedScheduledPublicationClaims([verified])).toEqual([
    { kind: 'morning-briefing', momentKey: message.id, hasSavedNotice: true },
    { kind: 'morning-calendar-birthday', momentKey: key, hasSavedNotice: true },
  ]);
  expect(proactivePublishingCostsView([], [verified])).toMatchObject({
    byKind: [{ label: 'Calendar birthdays', saved: 1, shared: 1, unknown: 0 }],
  });
  expect(briefingCostPublication({ ...message, hiddenAt: new Date() }, task, owner)).toBeNull();
});

const newsTask = {
  id: 'news-task',
  agentId: 'news-owner',
  createdAt: new Date('2026-12-10T15:45:00Z'),
  type: 'scheduled',
  trust: 'assistant',
  status: 'done',
  parentTaskId: null,
  externalEventId: 'schedule:news-schedule:2026-12-10T15:45:00.000Z',
  trigger: {
    source: 'schedule',
    externalEventId: 'schedule:news-schedule:2026-12-10T15:45:00.000Z',
    payload: {
      schedule: DAILY_BRIEFING,
      job: 'briefing.compose',
      scheduleId: 'news-schedule',
      occurrenceId: 'schedule:news-schedule:2026-12-10T15:45:00.000Z',
    },
  },
};
const newsSection = {
  type: 'news',
  title: 'Personal news',
  items: [
    { title: 'Library exhibit opens', url: null, reason: { kind: 'topic', value: 'Archives' } },
    { title: 'North Harbor routes', url: null, reason: { kind: 'place', value: 'North Harbor' } },
  ],
};
const newsMomentKey = 'news-digest:news-task';
const newsEnvelope = (sections: unknown[]) => ({
  type: 'data-card',
  data: { kind: 'briefing', id: 'briefing-news-task', timeZone: 'UTC', sections },
});
const newsMessage = {
  id: 'briefing:news-task',
  taskId: newsTask.id,
  role: 'assistant',
  origin: 'assistant',
  hiddenAt: null,
  channelMessageId: null,
  parts: [{ type: 'text', text: 'Your briefing' }, newsEnvelope([newsSection])],
};

it.each([newsMessage, { ...newsMessage, id: 'db-news-message', channelMessageId: newsMessage.id }])(
  'counts saved news once and shares its briefing model cost for $id',
  async (message) => {
    const saved = briefingCostPublication(message, newsTask, newsTask.agentId);
    if (!saved) throw new Error('Missing news publication');
    const receipt = {
      ...saved,
      events: [
        {
          id: 'briefing-cost',
          reservationId: null,
          usd: '0.010000',
          evidence: { basis: 'provider_reported' as const },
        },
      ],
      attempts: [],
    };
    expect(receipt.cardKeys).toEqual([newsMomentKey]);
    const claims = savedScheduledPublicationClaims([receipt, receipt]);
    expect(
      await savedPulseDeliveriesView(async () => claims, newsTask.agentId, newsTask.createdAt),
    ).toMatchObject({
      delivered: 2,
      byKind: [
        { label: 'Morning Briefing', delivered: 1, recordOnly: 0 },
        { label: 'Personal news', delivered: 1, recordOnly: 0 },
      ],
    });
    expect(proactivePublishingCostsView([], [receipt, receipt])).toMatchObject({
      briefing: { saved: 1, known: 1, reportedMicros: 10_000 },
      byKind: [{ label: 'Personal news', saved: 1, shared: 1, unknown: 0 }],
    });
  },
);

const calendarEnvelope = (morningStackCount: number) => ({
  type: 'data-card',
  data: { ...newsEnvelope([]).data, morningStackCount },
});
const calendarCard = (digit: string) => ({
  type: 'data-card',
  data: {
    kind: 'proactive-alert',
    id: `morning-calendar:${digit.repeat(64)}`,
    category: 'calendar',
    title: 'Library visit',
  },
});

it.each([newsMessage, { ...newsMessage, id: 'db-message', channelMessageId: newsMessage.id }])(
  'credits only unique ranked Calendar cards in the saved Morning publication for $id',
  async (message) => {
    const first = calendarCard('a');
    const second = calendarCard('b');
    const envelope = calendarEnvelope(1);
    const check = async (parts: unknown[], expected: string[]) => {
      const publication = briefingCostPublication(
        { ...message, parts: [{ type: 'text', text: 'Today' }, ...parts] },
        newsTask,
        newsTask.agentId,
      );
      if (!publication) throw new Error('Missing Morning publication');
      const saved = { ...publication, events: [], attempts: [], verifiedMorningKeys: [] };
      const claims = savedScheduledPublicationClaims([saved]);
      expect(
        claims.filter(({ kind }) => kind === 'morning-calendar').map(({ momentKey }) => momentKey),
      ).toEqual(expected);
      const activity = await savedPulseDeliveriesView(
        async () => claims,
        newsTask.agentId,
        newsTask.createdAt,
      );
      expect(activity.delivered).toBe(1 + expected.length);
      expect(proactivePublishingCostsView([], [saved]).byKind).toEqual(
        expected.length
          ? [
              {
                label: 'Morning calendar cards',
                saved: expected.length,
                shared: expected.length,
                unknown: 0,
              },
            ]
          : [],
      );
    };
    await check([calendarEnvelope(2), first, second], [first.data.id, second.data.id]);
    await check([envelope, first, second], [first.data.id]);
    await check([calendarEnvelope(2), first, second, first], [second.data.id]);
    await check([calendarEnvelope(2), first, first], []);
    await check([calendarEnvelope(2), first], []);
    await check([calendarEnvelope(0), first], []);
    await check([newsEnvelope([]), first], []);
    await check([envelope, first, envelope], []);
    for (const patch of [
      { category: 'commitment' },
      { title: '  ' },
      { id: 'morning-calendar:other' },
    ]) {
      await check([envelope, { ...first, data: { ...first.data, ...patch } }], []);
    }
  },
);

it('requires a unique Morning envelope before crediting a shared model-free job', () => {
  const plain = calendarEnvelope(1);
  const free = { ...plain, data: { ...plain.data, modelDispatch: briefingModelNotDispatched } };
  const calendar = calendarCard('a');
  const report = (envelopes: unknown[], metered = false) => {
    const saved = briefingCostPublication(
      { ...newsMessage, parts: [...envelopes, calendar] },
      newsTask,
      newsTask.agentId,
    );
    if (!saved) throw new Error('Missing morning publication');
    const event = {
      id: 'prior-attempt',
      reservationId: null,
      usd: '0.003000',
      evidence: { basis: 'provider_reported' as const },
    };
    return proactivePublishingCostsView(
      [],
      [{ ...saved, verifiedMorningKeys: [], events: metered ? [event] : [], attempts: [] }],
    );
  };
  expect(report([free])).toMatchObject({
    briefing: { saved: 1, known: 1, provenZero: 1 },
    sharedWithoutDispatch: [{ label: 'Morning calendar cards', covered: 1, saved: 1 }],
  });
  expect(report([plain], true).briefing).toMatchObject({ known: 1, reportedMicros: 3000 });
  for (const parts of [
    [free, { ...plain, data: { ...plain.data, id: 'briefing-other' } }],
    [free, plain],
    [plain, free],
    [free, free],
  ]) {
    expect(report(parts)).toMatchObject({
      briefing: { saved: 1, known: 0, unknown: 1, provenZero: 0 },
      byKind: [],
      sharedWithoutDispatch: [],
      publishingJobsByKind: [],
    });
    expect(report(parts, true)).toMatchObject({
      briefing: { known: 0, unknown: 1, partialReportedMicros: 3000 },
      publishingJobsByKind: [],
    });
  }
});

it('requires valid news in the canonical briefing envelope for a verified owner task', () => {
  const spoofed = { type: 'data-card', data: { kind: 'proactive-alert', id: newsMomentKey } };
  const sibling = newsEnvelope([newsSection]);
  for (const parts of [
    [newsEnvelope([]), spoofed],
    [newsEnvelope([]), { ...sibling, data: { ...sibling.data, id: 'another-briefing' } }],
    [newsEnvelope([newsSection]), sibling],
    [newsEnvelope([newsSection, newsSection])],
    [newsEnvelope([{ ...newsSection, items: [] }])],
    [newsEnvelope([{ ...newsSection, items: [{ title: 'No reason' }] }])],
  ]) {
    const publication = briefingCostPublication(
      { ...newsMessage, parts },
      newsTask,
      newsTask.agentId,
    );
    expect(publication?.cardKeys).not.toContain(newsMomentKey);
  }
  expect(briefingCostPublication(newsMessage, newsTask, 'different-owner')).toBeNull();
  expect(
    briefingCostPublication({ ...newsMessage, hiddenAt: new Date() }, newsTask, newsTask.agentId),
  ).toBeNull();
  expect(
    briefingCostPublication(
      { ...newsMessage, id: 'unbound-news-message' },
      newsTask,
      newsTask.agentId,
    )?.cardKeys,
  ).not.toContain(newsMomentKey);
  expect(
    briefingCostPublication(newsMessage, { ...newsTask, trust: 'owner' }, newsTask.agentId)
      ?.cardKeys,
  ).not.toContain(newsMomentKey);
});

it('counts a renewal with task evidence once and retains other saved renewals with unknown cost', () => {
  const renewalKey = 'renewal:digest:2026-11';
  const renewal = {
    ...publication,
    kind: 'renewal' as const,
    publicationKey: renewalKey,
    cardKeys: [],
    noModelDispatch: true,
  };
  const claims = [
    { kind: 'renewal', momentKey: renewalKey, hasSavedNotice: true },
    { kind: 'renewal', momentKey: 'renewal:digest:2026-12', hasSavedNotice: true },
  ];
  expect(proactivePublishingCostsView(claims, [renewal])).toMatchObject({
    renewals: { saved: 1, known: 1, provenZero: 1 },
    byKind: [{ label: 'Monthly renewals without task evidence', saved: 1, shared: 0, unknown: 1 }],
  });
});

it('distinguishes documented zero, absent evidence and incomplete attempts', () => {
  expect(proactivePublishingCostsView([], [publication]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
  });
  const withoutDispatch = { ...publication, noModelDispatch: true };
  expect(proactivePublishingCostsView([], [withoutDispatch]).briefing).toMatchObject({
    saved: 1,
    known: 1,
    unknown: 0,
    provenZero: 1,
  });
  const open = {
    ...withoutDispatch,
    attempts: [{ id: 'attempt', status: 'unknown', attemptStartedAt: new Date() }],
    events: [
      {
        id: 'settled',
        reservationId: null,
        usd: '0.003000',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([], [open]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
    hasPartialAmount: true,
    partialEstimatedMicros: 3_000,
  });
});

it('withholds costs on ambiguous or unbound publications and reservations', () => {
  const event = {
    id: 'stray-event',
    reservationId: 'foreign-reservation',
    usd: '0.010000',
    evidence: { basis: 'provider_reported' as const },
  };
  const orphan = { ...publication, events: [event] };
  const legacy = { ...orphan, canonicalPublication: false };
  const duplicate = { ...orphan, messageId: 'another-copy' };
  for (const rows of [[orphan], [legacy], [orphan, duplicate]]) {
    expect(proactivePublishingCostsView([], rows).briefing).toMatchObject({
      saved: 1,
      known: 0,
      unknown: 1,
      hasPartialAmount: false,
    });
  }
});

it('recognizes the whole evening only with its canonical message and owned schedule task', () => {
  const owner = 'fixture-owner';
  const occurrence = 'schedule:fixture:2026-11-26T19:30:00.000Z';
  const key = 'evening-look-ahead:combined:fixture-owner:2026-11-27';
  const task = {
    id: 'fixture-task',
    agentId: owner,
    createdAt: new Date('2026-11-26T19:30:00Z'),
    type: 'scheduled',
    trust: 'assistant',
    status: 'done',
    externalEventId: occurrence,
    parentTaskId: null,
    trigger: {
      source: 'schedule',
      externalEventId: occurrence,
      payload: {
        schedule: TOMORROW_CHECK_SCHEDULE.name,
        scheduleId: 'fixture',
        occurrenceId: occurrence,
        eveningCommitmentCheck: true,
      },
    },
  } as const;
  const message = {
    id: 'fixture-message',
    taskId: task.id,
    role: 'assistant',
    origin: 'assistant',
    hiddenAt: null,
    channelMessageId: key,
    parts: [
      {
        type: 'data-card',
        data: { kind: 'proactive-alert', id: 'evening-school-closure:2026-11-27' },
      },
    ],
  } as const;
  const evening = briefingCostPublication(message, task, owner);
  expect(evening).toMatchObject({ kind: 'evening-look-ahead', publicationKey: key });
  if (!evening) throw new Error('Missing evening publication');
  expect(savedScheduledPublicationClaims([{ ...evening, events: [], attempts: [] }])).toEqual([
    { momentKey: key, kind: 'evening-look-ahead', hasSavedNotice: true },
    {
      momentKey: 'evening-school-closure:2026-11-27',
      kind: 'evening-school-closure',
      hasSavedNotice: true,
    },
  ]);
  expect(briefingCostPublication(message, { ...task, agentId: 'foreign' }, owner)).toBeNull();
  expect(briefingCostPublication(message, { ...task, externalEventId: 'other' }, owner)).toBeNull();
  expect(
    briefingCostPublication(
      { ...message, channelMessageId: 'evening-look-ahead:fixture-owner:2026-11-27' },
      task,
      owner,
    ),
  ).toBeNull();
  expect(
    briefingCostPublication({ ...message, channelMessageId: null, id: key }, task, owner),
  ).toEqual({ ...evening, messageId: key });
});

it('keeps the cost of a whole evening and its exact child separate', () => {
  const evening = {
    ...publication,
    kind: 'evening-look-ahead' as const,
    messageId: 'ev-message',
    taskId: 'ev-task',
    publicationKey: 'ev-key',
    cardKeys: ['evening-school-closure:fixture'],
    events: [
      {
        id: 'ev-event',
        reservationId: null,
        usd: '0.004000',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([], [evening, evening])).toMatchObject({
    evening: { saved: 1, known: 1, estimatedMicros: 4000 },
    byKind: [{ label: 'School closures', saved: 1, shared: 1, unknown: 0 }],
  });
  expect(
    proactivePublishingCostsView([], [evening, { ...evening, messageId: 'other' }]),
  ).toMatchObject({ evening: { saved: 1, known: 0, unknown: 1 } });
});

it('keeps one evening delivery and withholds conflicting replay costs across task IDs', () => {
  const event = {
    id: 'first-attempt',
    reservationId: null,
    usd: '0.01',
    evidence: { basis: 'provider_reported' as const },
  };
  const evening = {
    ...publication,
    kind: 'evening-look-ahead' as const,
    publicationKey: 'evening-look-ahead:combined:owner:2026-12-12',
    cardKeys: ['evening-school-closure:2026-12-12'],
    events: [event],
  };
  const retry = {
    ...evening,
    messageId: 'second-message',
    taskId: 'second-task',
    events: [{ ...event, id: 'second-attempt' }],
  };
  const publications = [evening, retry];
  expect(
    new Set(savedScheduledPublicationClaims(publications).map(({ momentKey }) => momentKey)),
  ).toEqual(new Set([evening.publicationKey, ...evening.cardKeys]));
  expect(proactivePublishingCostsView([], publications)).toMatchObject({
    evening: { saved: 1, known: 0, unknown: 1, reportedMicros: 0 },
    byKind: [{ label: 'School closures', saved: 1, shared: 0, unknown: 1 }],
  });
});

it('keeps a saved publication visible when its cost evidence is unavailable', () => {
  const unavailable = {
    ...publication,
    noModelDispatch: true,
    costEvidenceUnavailable: true as const,
  };
  expect(savedScheduledPublicationClaims([unavailable])[0]).toMatchObject({ hasSavedNotice: true });
  expect(proactivePublishingCostsView([], [unavailable]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
  });
});

it('keeps a metered Morning Briefing retry partial when its saved card claims no dispatch', () => {
  const retry = {
    ...publication,
    noModelDispatch: true,
    events: [
      {
        id: 'prior-attempt',
        reservationId: null,
        usd: '0.003000',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([], [retry]).briefing).toMatchObject({
    saved: 1,
    known: 0,
    unknown: 1,
    provenZero: 0,
    hasPartialAmount: true,
    partialEstimatedMicros: 3000,
  });
});

it('treats an explicit Evening witness as zero only with a finished task and consistent ledger', () => {
  const evening = {
    ...publication,
    kind: 'evening-look-ahead' as const,
    noModelDispatch: true,
    cardKeys: ['evening-school-closure:fixture'],
  };
  expect(proactivePublishingCostsView([], [evening])).toMatchObject({
    evening: { saved: 1, known: 1, unknown: 0, provenZero: 1 },
    byKind: [{ label: 'School closures', saved: 1, shared: 1, unknown: 0 }],
  });
  for (const variant of [
    { ...evening, noModelDispatch: false },
    { ...evening, taskDone: false },
    { ...evening, costEvidenceUnavailable: true as const },
    { ...evening, modelCallObserved: true as const },
    {
      ...evening,
      attempts: [{ id: 'unresolved', status: 'unknown', attemptStartedAt: new Date() }],
    },
  ]) {
    expect(proactivePublishingCostsView([], [variant]).evening).toMatchObject({
      saved: 1,
      known: 0,
      unknown: 1,
      provenZero: 0,
    });
  }
  const conflict = {
    ...evening,
    events: [
      {
        id: 'priced',
        reservationId: null,
        usd: '0.003000',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([], [conflict]).evening).toMatchObject({
    known: 0,
    unknown: 1,
    provenZero: 0,
    hasPartialAmount: true,
    partialEstimatedMicros: 3000,
  });
});

it('withholds conflicting settlements and same-binding evidence regardless of replay order', () => {
  const event = {
    id: 'observed',
    reservationId: null,
    usd: '0.007000',
    evidence: { basis: 'provider_reported' as const },
  };
  const witness = { ...publication, noModelDispatch: true };
  const billed = { ...publication, events: [event] };
  for (const rows of [
    [witness, billed],
    [billed, witness],
    [{ ...publication, events: [event, { ...event, usd: '0.009000' }] }],
    [{ ...publication, events: [event, { ...event, evidence: { basis: 'token_rate' as const } }] }],
  ]) {
    expect(proactivePublishingCostsView([], rows).briefing).toMatchObject({
      saved: 1,
      known: 0,
      unknown: 1,
      provenZero: 0,
      reportedMicros: 0,
      estimatedMicros: 0,
    });
  }
});

it('counts only uniquely linked scheduled cards whose complete publisher made no model call', () => {
  const key = 'evening-school-closure:fixture';
  const evening = {
    ...publication,
    kind: 'evening-look-ahead' as const,
    noModelDispatch: true,
    cardKeys: [key],
  };
  const other = {
    ...evening,
    publicationKey: 'evening:other',
    messageId: 'other',
    taskId: 'other',
  };
  const mixed = { ...other, noModelDispatch: false, cardKeys: ['evening-school-closure:second'] };
  const costs = proactivePublishingCostsView([], [evening, { ...evening }, mixed]);
  expect(costs.sharedWithoutDispatch).toEqual([{ label: 'School closures', covered: 1, saved: 2 }]);
  expect(costs.byKind).toEqual([{ label: 'School closures', saved: 2, shared: 2, unknown: 0 }]);
  for (const rows of [
    [evening, other],
    [evening, { ...evening, noModelDispatch: false }],
    [{ ...evening, modelCallObserved: true as const }],
    [{ ...evening, costEvidenceUnavailable: true as const }],
    [{ ...evening, taskDone: false }],
    [{ ...evening, attempts: [{ id: 'open', status: 'reserved', attemptStartedAt: null }] }],
    [
      {
        ...evening,
        noModelDispatch: false,
        events: [
          {
            id: 'event',
            reservationId: null,
            usd: '0.000000',
            evidence: { basis: 'provider_reported' as const },
          },
        ],
      },
    ],
  ])
    expect(proactivePublishingCostsView([], rows).sharedWithoutDispatch).toEqual([]);
});

it('counts the two school care notices separately while pricing their one shared job once', async () => {
  const lead: BriefingCostPublication = {
    ...publication,
    kind: 'school-care-lead',
    publicationKey: 'school-care-lead:schedule:school:2026-11-09T16:00:00.000Z',
    cardKeys: [`break-coverage:${'a'.repeat(64)}`, `school-closure:${'b'.repeat(64)}`],
    noModelDispatch: true,
  };
  const both = { ...lead, verifiedSchoolLeadDays: [14, 3] as const };
  const claims = savedScheduledPublicationClaims([both, both]);
  const deliveries = await savedPulseDeliveriesView(async () => [], 'owner', new Date(), claims);
  expect(deliveries).toEqual({
    delivered: 2,
    recordOnly: 0,
    byKind: [{ label: 'School care briefings', delivered: 2, recordOnly: 0 }],
  });
  expect(proactivePublishingCostsView([], [both, both])).toMatchObject({
    schoolCareLeads: { saved: 1, known: 1, provenZero: 1 },
    byKind: [],
  });
  expect(savedScheduledPublicationClaims([lead])).toEqual([]);
  expect(savedScheduledPublicationClaims([{ ...both, canonicalPublication: false }])).toEqual([]);
  expect(savedScheduledPublicationClaims([{ ...both, verifiedSchoolLeadDays: [3, 3] }])).toEqual(
    [],
  );
  expect(savedScheduledPublicationClaims([{ ...both, costEvidenceUnavailable: true }])).toEqual(
    claims.slice(0, 2),
  );
});

it('counts one school care task and requires independent delivery and uncontradicted cost evidence', () => {
  const gap = {
    kind: 'break-coverage',
    momentKey: `break-coverage:${'a'.repeat(64)}`,
    hasSavedNotice: true,
  };
  const closure = {
    kind: 'school-day-change',
    momentKey: `school-closure:${'b'.repeat(64)}`,
    hasSavedNotice: true,
  };
  const lead: BriefingCostPublication = {
    ...publication,
    kind: 'school-care-lead',
    publicationKey: 'school-care-lead:schedule:school:2026-11-09T16:00:00.000Z',
    cardKeys: [gap.momentKey, closure.momentKey],
    noModelDispatch: true,
  };
  expect(proactivePublishingCostsView([], [lead])).toMatchObject({
    byKind: [],
    sharedWithoutDispatch: [],
  });
  expect(proactivePublishingCostsView([gap, gap, closure], [lead, { ...lead }])).toMatchObject({
    schoolCareLeads: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
    weeklyReviews: { saved: 0 },
    byKind: [
      { label: 'School break coverage', saved: 1, shared: 1, unknown: 0 },
      { label: 'School closure leads', saved: 1, shared: 1, unknown: 0 },
    ],
    sharedWithoutDispatch: [
      { label: 'School break coverage', saved: 1, covered: 1 },
      { label: 'School closure leads', saved: 1, covered: 1 },
    ],
  });
  const zeroEvent = {
    id: 'reported-zero',
    reservationId: null,
    usd: '0.000000',
    evidence: { basis: 'provider_reported' as const },
  };
  for (const rows of [
    [{ ...lead, events: [zeroEvent] }],
    [{ ...lead, attempts: [{ id: 'unsettled', status: 'reserved', attemptStartedAt: null }] }],
    [{ ...lead, costEvidenceUnavailable: true as const }],
    [{ ...lead, taskDone: false }],
    [lead, { ...lead, noModelDispatch: false }],
    [{ ...lead, noModelDispatch: false }, lead],
    [lead, { ...lead, messageId: 'other' }],
    [lead, { ...lead, publicationKey: 'school-care-lead:other', messageId: 'other' }],
  ]) {
    const costs = proactivePublishingCostsView([gap, closure], rows);
    expect(costs.schoolCareLeads).toMatchObject({ known: 0, provenZero: 0 });
    expect(costs.schoolCareLeads.unknown).toBeGreaterThan(0);
    expect(costs.sharedWithoutDispatch).toEqual([]);
  }
});

it('joins only verified ranked commitments to one publisher and never creates a delivery', () => {
  const key = 'commitment-due:fixture:2027-01-22T20:00:00.000Z';
  const due = { kind: 'commitment-due', momentKey: key, hasSavedNotice: true };
  const witness = {
    ...publication,
    cardKeys: [],
    verifiedMorningKeys: [key],
    noModelDispatch: true,
  };
  expect(proactivePublishingCostsView([], [witness]).byKind).toEqual([]);
  expect(proactivePublishingCostsView([due], [{ ...publication, cardKeys: [key] }]).byKind).toEqual(
    [{ label: 'Commitments due', saved: 1, shared: 0, unknown: 1 }],
  );
  expect(proactivePublishingCostsView([due, due], [witness, witness])).toMatchObject({
    briefing: { saved: 1, provenZero: 1 },
    sharedWithoutDispatch: [{ label: 'Commitments due', saved: 1, covered: 1 }],
    byKind: [{ label: 'Commitments due', saved: 1, shared: 1, unknown: 0 }],
  });
  const event = {
    id: 'priced',
    reservationId: null,
    usd: '0.000000',
    evidence: { basis: 'provider_reported' as const },
  };
  for (const rows of [
    [
      witness,
      { ...witness, publicationKey: 'briefing:other', taskId: 'other', messageId: 'other' },
    ],
    [{ ...witness, noModelDispatch: false, events: [event] }],
    [{ ...witness, modelCallObserved: true as const }],
    [{ ...witness, canonicalPublication: false }],
    [{ ...witness, taskDone: false }],
    [{ ...witness, verifiedMorningKeys: [key + '-other'] }],
  ])
    expect(proactivePublishingCostsView([due], rows).sharedWithoutDispatch).toEqual([]);
});

it('attributes a model-free Pulse job only to its verified saved moment and leaves paid jobs whole', () => {
  const saved = { kind: 'event-lead', momentKey: 'event-lead:fixture', hasSavedNotice: true };
  const second = { ...saved, momentKey: 'event-lead:second' };
  const pulse = {
    ...publication,
    kind: 'pulse-execution' as const,
    publicationKey: 'pulse-execution:task',
    cardKeys: [saved.momentKey],
    noModelDispatch: true,
    verifiedPulseKind: saved.kind,
  };
  const paid = {
    ...pulse,
    taskId: 'other',
    publicationKey: 'pulse-execution:other',
    messageId: 'second',
    noModelDispatch: false,
    verifiedPulseKind: undefined,
    cardKeys: [second.momentKey],
    events: [
      {
        id: 'billed',
        reservationId: null,
        usd: '0.002400',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  expect(proactivePublishingCostsView([saved, saved, second], [pulse, pulse, paid])).toMatchObject({
    pulseExecutions: { saved: 2, known: 2, provenZero: 1, estimatedMicros: 2400 },
    byKind: [{ label: 'Upcoming events', saved: 2, shared: 2, unknown: 0 }],
    sharedWithoutDispatch: [{ label: 'Upcoming events', saved: 2, covered: 1 }],
    publishingJobsByKind: [
      {
        label: 'Upcoming events',
        saved: 2,
        covered: 2,
        jobs: 2,
        reportedMicros: 0,
        estimatedMicros: 2400,
      },
    ],
  });
  for (const claims of [
    [],
    [{ ...saved, hasSavedNotice: false }],
    [{ ...saved, kind: 'bill-due' }],
  ]) {
    const result = proactivePublishingCostsView(claims, [pulse]);
    expect(result.sharedWithoutDispatch).toEqual([]);
    expect(result.publishingJobsByKind).toEqual([]);
  }
  for (const rows of [
    [paid],
    [{ ...pulse, taskDone: false }],
    [{ ...pulse, noModelDispatch: false }],
    [{ ...pulse, verifiedPulseKind: undefined }],
    [{ ...pulse, cardKeys: [saved.momentKey, second.momentKey] }],
    [{ ...pulse, attempts: [{ id: 'r', status: 'released', attemptStartedAt: null }] }],
    [{ ...pulse, modelCallObserved: true as const }],
    [{ ...pulse, events: paid.events }],
    [pulse, { ...paid, taskId: pulse.taskId }],
    [pulse, { ...paid, cardKeys: pulse.cardKeys }],
  ])
    expect(proactivePublishingCostsView([saved, second], rows).sharedWithoutDispatch).toEqual([]);
});

it('shares mixed Morning costs only with independently delivered occurrences and a unique publisher', () => {
  const bill = { kind: 'bill-due', momentKey: `bill-due:${'a'.repeat(64)}`, hasSavedNotice: true };
  const paidBill = { ...bill, momentKey: `bill-due:${'b'.repeat(64)}` };
  const invitation = {
    kind: 'rsvp-pending',
    momentKey: `rsvp-pending:first:${'c'.repeat(64)}`,
    hasSavedNotice: true,
  };
  const morning = {
    ...publication,
    // The invitation is an embedded row. A copied alert ID for another bill has no receipt here.
    cardKeys: [bill.momentKey, paidBill.momentKey],
    verifiedMorningKeys: [bill.momentKey, invitation.momentKey],
    noModelDispatch: true,
  };
  const paid = {
    ...publication,
    taskId: 'second',
    messageId: 'briefing:second',
    publicationKey: 'briefing:second',
    cardKeys: [paidBill.momentKey],
    verifiedMorningKeys: [paidBill.momentKey],
    events: [
      {
        id: 'reported',
        reservationId: null,
        usd: '0.003500',
        evidence: { basis: 'provider_reported' as const },
      },
    ],
  };
  expect(savedScheduledPublicationClaims([morning])).toEqual([
    { kind: 'morning-briefing', momentKey: morning.publicationKey, hasSavedNotice: true },
  ]);
  expect(proactivePublishingCostsView([], [morning, paid])).toMatchObject({
    byKind: [],
    sharedWithoutDispatch: [],
  });
  expect(
    proactivePublishingCostsView([{ ...invitation, hasSavedNotice: false }, paidBill], [morning]),
  ).toMatchObject({
    byKind: [{ label: 'Bills due', saved: 1, shared: 0, unknown: 1 }],
    sharedWithoutDispatch: [],
  });
  const claims = [bill, invitation, paidBill];
  expect(proactivePublishingCostsView([...claims, bill], [morning, paid, morning])).toMatchObject({
    briefing: { saved: 2, known: 2, provenZero: 1, reportedMicros: 3500 },
    byKind: [
      { label: 'Bills due', saved: 2, shared: 2, unknown: 0 },
      { label: 'RSVP reminders', saved: 1, shared: 1, unknown: 0 },
    ],
    sharedWithoutDispatch: [
      { label: 'Bills due', covered: 1, saved: 2 },
      { label: 'RSVP reminders', covered: 1, saved: 1 },
    ],
  });

  // An ambiguous bill does not invalidate its independently verified invitation sibling.
  const ambiguous = { ...paid, verifiedMorningKeys: [paidBill.momentKey, bill.momentKey] };
  expect(proactivePublishingCostsView(claims, [morning, ambiguous])).toMatchObject({
    byKind: [
      { label: 'Bills due', saved: 2, shared: 1, unknown: 1 },
      { label: 'RSVP reminders', saved: 1, shared: 1, unknown: 0 },
    ],
    sharedWithoutDispatch: [{ label: 'RSVP reminders', covered: 1, saved: 1 }],
  });
  const conflict = { ...morning, verifiedMorningKeys: [bill.momentKey] };
  for (const rows of [
    [morning, conflict],
    [conflict, morning],
  ]) {
    expect(proactivePublishingCostsView(claims, [...rows, paid])).toMatchObject({
      briefing: { saved: 2, known: 1, unknown: 1, provenZero: 0, reportedMicros: 3500 },
      byKind: [
        { label: 'Bills due', saved: 2, shared: 1, unknown: 1 },
        { label: 'RSVP reminders', saved: 1, shared: 0, unknown: 1 },
      ],
      sharedWithoutDispatch: [],
    });
  }
});

it('counts each complete publishing job once per covered kind and each saved moment once', () => {
  const bill = (digit: string) => ({
    kind: 'bill-due',
    momentKey: `bill-due:${digit.repeat(64)}`,
    hasSavedNotice: true,
  });
  const first = bill('a');
  const second = bill('b');
  const free = bill('c');
  const incomplete = bill('d');
  const recordOnly = { ...bill('e'), hasSavedNotice: false };
  const calendar = `morning-calendar:${'f'.repeat(64)}`;
  const provider = {
    id: 'reported',
    reservationId: null,
    usd: '0.003500',
    evidence: { basis: 'provider_reported' as const },
  };
  const paid = {
    ...publication,
    messageId: publication.publicationKey,
    // The Calendar card is verified by the scheduled publication itself.
    cardKeys: [calendar],
    verifiedMorningKeys: [first.momentKey, second.momentKey, recordOnly.momentKey],
    events: [
      provider,
      provider,
      {
        id: 'estimated',
        reservationId: null,
        usd: '0.000501',
        evidence: { basis: 'token_rate' as const },
      },
    ],
  };
  const modelFree = {
    ...publication,
    taskId: 'free',
    messageId: 'briefing:free',
    publicationKey: 'briefing:free',
    cardKeys: [],
    verifiedMorningKeys: [free.momentKey],
    noModelDispatch: true,
  };
  const partial = {
    ...publication,
    taskId: 'partial',
    messageId: 'briefing:partial',
    publicationKey: 'briefing:partial',
    cardKeys: [],
    verifiedMorningKeys: [incomplete.momentKey],
    events: [{ ...provider, id: 'partial' }],
    attempts: [{ id: 'open', status: 'reserved', attemptStartedAt: null }],
  };
  const claims = [first, second, free, incomplete, recordOnly, first];
  const costs = proactivePublishingCostsView(claims, [partial, modelFree, paid, { ...paid }]);
  expect(costs.briefing).toMatchObject({
    saved: 3,
    known: 2,
    unknown: 1,
    reportedMicros: 3500,
    estimatedMicros: 501,
    partialReportedMicros: 3500,
  });
  const amount = { reportedMicros: 3500, estimatedMicros: 501 };
  const bills = { label: 'Bills due', saved: 4, covered: 3, jobs: 2, ...amount };
  const calendarRow = { label: 'Morning calendar cards', saved: 1, covered: 1, jobs: 1, ...amount };
  expect(costs.publishingJobsByKind).toEqual([bills, calendarRow]);
  // An ambiguous child loses coverage without invalidating its siblings.
  const ambiguous = { ...modelFree, verifiedMorningKeys: [first.momentKey, free.momentKey] };
  expect(
    proactivePublishingCostsView(claims, [paid, ambiguous, partial]).publishingJobsByKind,
  ).toEqual([{ ...bills, covered: 2 }, calendarRow]);
});

it('withholds per-kind job amounts for unverified, unknown, incomplete or conflicting evidence', () => {
  const shipment = {
    kind: 'delivery-today',
    momentKey: 'delivery-today:fixture',
    hasSavedNotice: true,
  };
  const paid = {
    ...publication,
    messageId: publication.publicationKey,
    verifiedMorningKeys: [shipment.momentKey],
    events: [
      {
        id: 'reported',
        reservationId: null,
        usd: '0.012000',
        evidence: { basis: 'provider_reported' as const },
      },
    ],
  };
  const report = (rows: BriefingCostPublication[]) =>
    proactivePublishingCostsView([shipment], rows).publishingJobsByKind;
  for (const rows of [
    [{ ...paid, verifiedMorningKeys: undefined }],
    [{ ...paid, verifiedMorningKeys: [] }],
    [{ ...paid, taskDone: false }],
    [{ ...paid, noModelDispatch: true }],
    [{ ...paid, costEvidenceUnavailable: true as const }],
    [{ ...paid, canonicalPublication: false }],
    [paid, { ...paid, events: [] }],
    [paid, { ...paid, publicationKey: 'briefing:copy', messageId: 'briefing:copy' }],
    [
      paid,
      { ...paid, taskId: 'copy', publicationKey: 'briefing:copy', messageId: 'briefing:copy' },
    ],
  ])
    expect(report(rows)).toEqual([]);
  expect(
    proactivePublishingCostsView([{ ...shipment, kind: 'unsupported' }], [paid])
      .publishingJobsByKind,
  ).toEqual([]);
  const pulse = {
    ...paid,
    kind: 'pulse-execution' as const,
    publicationKey: 'pulse-execution:task',
    noModelDispatch: true,
    events: [],
  };
  expect(proactivePublishingCostsView([shipment], [pulse]).publishingJobsByKind).toEqual([]);
});

it('joins bounded saved and scheduled cost claims without double-counting a Weekly child', () => {
  const momentKey = `vehicle-service:${'a'.repeat(64)}`;
  const weekly: BriefingCostPublication = {
    ...publication,
    kind: 'weekly-review',
    publicationKey: 'weekly-review:fixture',
    cardKeys: [momentKey],
    noModelDispatch: true,
  };
  const vehicle = { kind: 'vehicle-service', momentKey, hasSavedNotice: true };
  const ordinary = Array.from({ length: pulseDeliveryReadLimit - 1 }, (_, i) => ({
    kind: 'event-lead',
    momentKey: `event-lead:${i}`,
    hasSavedNotice: true,
  }));
  for (const hasSavedNotice of [false, true]) {
    const report = proactivePublishingCostsView(
      [...ordinary, { ...vehicle, hasSavedNotice }],
      [weekly],
    );
    expect(report.weeklyReviews).toMatchObject({ saved: 1, known: 1, provenZero: 1 });
    expect(report.byKind).toEqual([
      { label: 'Upcoming events', saved: ordinary.length, shared: 0, unknown: ordinary.length },
      { label: 'Vehicle maintenance', saved: 1, shared: 1, unknown: 0 },
    ]);
    expect(report.sharedWithoutDispatch).toEqual([
      { label: 'Vehicle maintenance', saved: 1, covered: 1 },
    ]);
  }
  expect(() =>
    proactivePublishingCostsView([...ordinary, { ...vehicle, kind: 'mail-action' }], [weekly]),
  ).toThrow('Conflicting Pulse kinds');
  expect(() =>
    proactivePublishingCostsView([...ordinary, { ...vehicle, momentKey: 'another' }], [weekly]),
  ).toThrow('exceeded its bound');
  expect(() =>
    proactivePublishingCostsView(Array(pulseDeliveryReadLimit + 1).fill(vehicle), [weekly]),
  ).toThrow('exceeded its bound');
  expect(() =>
    proactivePublishingCostsView(
      [vehicle],
      [{ ...weekly, cardKeys: Array(pulseDeliveryReadLimit + 1).fill(momentKey) }],
    ),
  ).toThrow('exceeded its bound');
});

it('requires independent notice and no-call evidence for Calendar reconnect costs', () => {
  const key = 'b'.repeat(64);
  const kind = 'calendar-reconnect' as const;
  const notice = { kind, momentKey: key, hasSavedNotice: true };
  const proof = { ...publication, kind, publicationKey: key, cardKeys: [], noModelDispatch: true };
  const view = proactivePublishingCostsView;
  expect(view([], [proof]).calendarReconnect.saved).toBe(0);
  expect(view([{ ...notice, hasSavedNotice: false }], [proof]).calendarReconnect.saved).toBe(0);
  expect(view([notice], []).byKind).toMatchObject([{ saved: 1, unknown: 1 }]);
  expect(view([notice], [proof, proof]).calendarReconnect).toMatchObject({
    saved: 1,
    provenZero: 1,
  });
  for (const change of [
    { noModelDispatch: false },
    { taskDone: false },
    { attempts: [{ id: 'reserved', status: 'released', attemptStartedAt: null }] },
    { costEvidenceUnavailable: true as const },
  ]) {
    expect(view([notice], [{ ...proof, ...change }]).calendarReconnect).toMatchObject({
      saved: 1,
      unknown: 1,
      provenZero: 0,
    });
  }
});
