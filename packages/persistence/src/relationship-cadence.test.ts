import { describe, expect, it } from 'vitest';
import {
  type CadenceContact,
  type CadenceMail,
  readRelationshipCadence,
  selectWeeklyReconnects,
} from './relationship-cadence.js';

import { buildReconnectBatch, readWeeklyReconnectState } from './weekly-reconnect.js';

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
