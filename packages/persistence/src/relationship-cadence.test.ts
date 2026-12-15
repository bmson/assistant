import { describe, expect, it } from 'vitest';
import {
  type CadenceContact,
  type CadenceMail,
  readRelationshipCadence,
  selectWeeklyReconnects,
} from './relationship-cadence.js';

import {
  buildReconnectBatch,
  readWeeklyReconnectState,
  updateWeeklyReconnect,
  weeklyReconnectFeedbackCounts,
  weeklyReconnectView,
} from './weekly-reconnect.js';

const mailbox = 'assistant@example.test';
const person: CadenceContact = {
  id: 'fictional-person',
  name: 'Avery Quinn',
  identityAuthority: 'owner',
  trust: 'known',
  emails: ['avery@example.test'],
  relationshipCadence: {
    closenessTier: 'close',
    reconnectEveryDays: 2,
    sender: 'avery@example.test',
    mailbox,
  },
};
const mail: CadenceMail = {
  id: 'synthetic-mail',
  agentId: 'fixture-owner',
  mailbox,
  fromEmail: 'avery@example.test',
  providerReceivedAt: new Date('2026-11-01T06:30:00Z'),
  authenticated: true,
  ingestMode: 'direct',
  admittedSourceKind: 'message',
  admittedSourceId: 'synthetic-admission',
  messagePersisted: true,
  pipelineStage: 'message_persisted',
  scoreStatus: 'prepared',
  scoreOutcome: 'model_prepared',
  classificationStatus: 'prepared',
  preparedClassification: { automated: false },
  category: 'personal',
};
const input = {
  agentId: mail.agentId,
  mailbox,
  timeZone: 'America/Los_Angeles',
  asOf: new Date('2026-11-02T09:00:00Z'),
  contacts: [person],
};

describe('cadence read for D10', () => {
  it('counts owner-local dates across the fall clock change', () => {
    // Oct 31 at 23:30 local to Nov 2 at 01:00 local: two calendar days.
    const read = readRelationshipCadence({ ...input, mail: [mail] });
    expect(selectWeeklyReconnects(read)).toEqual([
      {
        personId: person.id,
        name: person.name,
        elapsedDays: 2,
        reconnectEveryDays: 2,
        overdueDays: 0,
      },
    ]);
  });

  it('keeps missing evidence, unavailable coverage and out-of-scope mail distinct', () => {
    for (const [messages, activeMailbox, expected] of [
      [[], mailbox, 'unknown'],
      [null, mailbox, 'unavailable'],
      [[mail], 'other@example.test', 'outside_permission'],
    ] as const) {
      const read = readRelationshipCadence({ ...input, mailbox: activeMailbox, mail: messages });
      expect(read.people).toMatchObject([{ evidence: expected, lastObservedContact: null }]);
      expect(selectWeeklyReconnects(read)).toEqual([]);
    }
  });

  it('checks current binding before carrying a prior observation forward', () => {
    const read = readRelationshipCadence({
      ...input,
      contacts: [
        person,
        { ...person, id: 'lookalike', trust: 'unknown', relationshipCadence: null },
      ],
      mail: [mail],
    });
    expect(read.coverage.email).toBe('outside_permission');
    expect(read.people).toMatchObject([
      { evidence: 'outside_permission', lastObservedContact: null },
    ]);
    expect(selectWeeklyReconnects(read)).toEqual([]);
  });
});

it('uses a newer confirmed text, keeps prior source tie order, and falls back on withdrawal', () => {
  const emailDate = mail.providerReceivedAt?.toISOString() ?? '';
  const events = new Map([
    [
      person.id,
      {
        sourceKind: 'calendar' as const,
        sourceRef: 'fixture-event',
        occurredAt: '2026-11-01T17:00:00.000Z',
      },
    ],
  ]);
  const texts = (occurredAt: string) => ({
    coverage: 'observed_only' as const,
    unavailablePersonIds: new Set<string>(),
    observations: new Map([
      [person.id, { sourceKind: 'message' as const, sourceRef: 'fixture-text', occurredAt }],
    ]),
  });
  const base = {
    ...input,
    mail: [mail],
    encounters: {
      coverage: 'observed_only' as const,
      observations: events,
      unavailablePersonIds: new Set<string>(),
    },
  };
  const kind = (settings: Parameters<typeof readRelationshipCadence>[0]) =>
    readRelationshipCadence(settings).people[0]?.lastObservedContact?.sourceKind;

  expect(kind({ ...input, mail: [mail], texts: texts(emailDate) })).toBe('email');
  expect(kind({ ...base, texts: texts('2026-11-01T17:00:00.000Z') })).toBe('calendar');
  expect(kind({ ...base, texts: texts('2026-11-02T01:00:00.000Z') })).toBe('message');
  expect(
    kind({ ...base, texts: { ...texts('2026-11-02T01:00:00.000Z'), coverage: 'unavailable' } }),
  ).toBe('calendar');

  const later = {
    ...base,
    asOf: new Date('2026-11-12T00:00:00.000Z'),
    texts: texts('2026-11-02T01:00:00.000Z'),
  };
  const roster = Array.from({ length: 4 }, (_, i) => ({
    ...person,
    id: `fixture-person-${i}`,
    emails: [`person-${i}@example.test`],
    relationshipCadence: { ...person.relationshipCadence!, sender: `person-${i}@example.test` },
  }));
  const sources = roster.map((row, i) => ({
    ...mail,
    id: row.id,
    fromEmail: row.emails[0]!,
    providerReceivedAt: new Date(Date.UTC(2026, 8, 1 + i)),
  }));
  expect(
    selectWeeklyReconnects(
      readRelationshipCadence({
        ...later,
        contacts: [...roster, person],
        mail: [...sources, mail],
      }),
    ).map(({ personId }) => personId),
  ).toEqual(roster.slice(0, 3).map(({ id }) => id));
});

it('ranks current evidence and discounts a repeated source without dropping an eligible person', () => {
  const read = readRelationshipCadence({ ...input, mail: [mail] });
  const original = read.people[0];
  if (!original?.lastObservedContact) throw new Error('Missing fictional contact evidence');
  const observation = original.lastObservedContact;
  const email = { ...original, personId: 'a-email' };
  const encounter = {
    ...original,
    personId: 'b-encounter',
    lastObservedContact: { ...observation, sourceKind: 'calendar' as const },
  };
  const candidates = { ...read, people: [email, encounter] };
  const state = readWeeklyReconnectState(null);
  const first = buildReconnectBatch(state, { ...read, people: [encounter] }, 'first');
  const order = (batch: typeof first) => batch.suggestions.map(({ personId }) => personId);

  // Both candidates reach the selected civil-day interval at the inclusive boundary.
  expect(order(buildReconnectBatch(state, candidates, 'next'))).toEqual(['b-encounter', 'a-email']);
  expect(order(buildReconnectBatch({ ...state, batch: first }, candidates, 'next'))).toEqual([
    'a-email',
    'b-encounter',
  ]);

  const newEncounter = {
    ...encounter,
    lastObservedContact: { ...encounter.lastObservedContact, sourceRef: 'new-confirmed-encounter' },
  };
  expect(
    order(
      buildReconnectBatch(
        { ...state, batch: first },
        { ...read, people: [email, newEncounter] },
        'next',
      ),
    ),
  ).toEqual(['b-encounter', 'a-email']);

  expect(
    selectWeeklyReconnects({ ...read, people: [{ ...email, reconnectEveryDays: 3 }] }),
  ).toEqual([]);
});

it('keeps feedback scoped to one owner, weekly occurrence, source and consent revision', () => {
  const now = new Date('2026-11-08T18:00:00Z');
  const read = readRelationshipCadence({ ...input, asOf: now, mail: [mail] });
  const base = {
    ...readWeeklyReconnectState(null),
    enabledSince: input.asOf.toISOString(),
    consentVersion: 1,
  };
  const batch = buildReconnectBatch(base, read, 'original');
  const state = { ...base, batch };
  const [row] = weeklyReconnectView(
    state,
    read.timeZone,
    true,
    now,
    read,
    input.agentId,
  ).suggestions;
  if (!row?.feedbackToken) throw new Error('Missing suggestion');
  const command = {
    kind: 'feedback',
    action: 'useful',
    token: row.feedbackToken,
    week: batch.week,
    personId: row.personId,
    revision: 0,
    operationId: '00000000-0000-4000-8000-000000000001',
  } as const;
  // Repositories without a feedback authority retain the previous contract.
  expect(
    weeklyReconnectView(state, read.timeZone, true, now, read).suggestions[0],
  ).not.toHaveProperty('feedbackToken');
  expect(updateWeeklyReconnect(state, command, read.timeZone, true, now, read)).toEqual({
    ok: false,
    state,
  });
  for (const changed of [
    { ...state, consentVersion: 2 },
    { ...state, batch: { ...batch, occurrenceId: 'replaced' } },
    { ...state, enabledSince: null },
  ]) {
    expect(
      updateWeeklyReconnect(changed, command, read.timeZone, true, now, read, input.agentId),
    ).toEqual({ ok: false, state: changed });
  }
  expect(
    updateWeeklyReconnect(state, command, read.timeZone, true, now, read, 'other-owner').ok,
  ).toBe(false);
  expect(
    updateWeeklyReconnect(
      state,
      command,
      read.timeZone,
      true,
      now,
      { ...read, people: [] },
      input.agentId,
    ).ok,
  ).toBe(false);
  const voted = updateWeeklyReconnect(
    state,
    command,
    read.timeZone,
    true,
    now,
    read,
    input.agentId,
  );
  const saved = voted.state.batch;
  if (!saved || !voted.ok) throw new Error('Missing saved vote');
  const after = new Date(+now + 1);
  expect(weeklyReconnectFeedbackCounts(input.agentId, 1, saved, now)).toBeNull();
  expect(weeklyReconnectFeedbackCounts(input.agentId, 1, saved, after)).toEqual({
    eligible: 1,
    rated: 1,
    useful: 1,
    dismissed: 0,
  });
  expect(
    weeklyReconnectFeedbackCounts(input.agentId, 1, { ...saved, occurrenceId: 'copied' }, after),
  ).toBeNull();
  const undo = {
    ...command,
    revision: 1,
    action: 'not_useful' as const,
    operationId: '00000000-0000-4000-8000-000000000002',
  };
  const changed = updateWeeklyReconnect(
    voted.state,
    undo,
    read.timeZone,
    true,
    now,
    read,
    input.agentId,
  );
  if (!changed.ok || !changed.state.batch) throw new Error('Missing changed vote');
  expect(weeklyReconnectFeedbackCounts(input.agentId, 1, changed.state.batch, after)).toEqual({
    eligible: 1,
    rated: 1,
    useful: 0,
    dismissed: 0,
  });
  expect(
    updateWeeklyReconnect(changed.state, command, read.timeZone, true, now, read, input.agentId).ok,
  ).toBe(false);
  const dismissed = updateWeeklyReconnect(
    changed.state,
    {
      ...command,
      action: 'dismiss',
      revision: 2,
      operationId: '00000000-0000-4000-8000-000000000003',
    },
    read.timeZone,
    true,
    now,
    read,
    input.agentId,
  );
  expect(dismissed.ok).toBe(true);
  expect(dismissed.state.never).toEqual([]);
  expect(
    updateWeeklyReconnect(
      dismissed.state,
      { kind: 'decision', personId: row.personId, week: batch.week, decision: 'never', version: 0 },
      read.timeZone,
      true,
      now,
      read,
      input.agentId,
    ).ok,
  ).toBe(false);
  const next = buildReconnectBatch(
    dismissed.state,
    { ...read, asOf: new Date(+now + 7 * 86400000).toISOString() },
    'next-week',
  );
  expect(next.suggestions).toHaveLength(1);
  expect(next.suggestions[0]?.feedback).toBeUndefined();
});
