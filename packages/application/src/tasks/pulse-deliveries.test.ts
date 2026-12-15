import {
  type PulseCandidateObservation,
  pulseActivityEvidence,
  pulseDeliveryReadLimit,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import {
  morningStackCandidateActivityView,
  pulseCandidateActivityView,
  savedPulseDeliveriesView,
} from './pulse-deliveries.js';

const now = new Date('2026-12-03T12:00:00Z');
const upcoming = { momentKey: 'event-lead:test', kind: 'event-lead', hasSavedNotice: true };

it('groups verified Morning News candidates by source without creating zero rows', () => {
  expect(morningStackCandidateActivityView([[]])).toEqual([]);
  expect(
    morningStackCandidateActivityView([
      [{ kind: 'news-digest', source: 'query', produced: 1, authorityHeld: 1 }],
      [{ kind: 'news-digest', source: 'feed', produced: 1, authorityHeld: 0 }],
      [{ kind: 'news-digest', source: 'query', produced: 1, authorityHeld: 0 }],
    ]),
  ).toEqual([
    {
      label: 'Personal news from feed',
      produced: 1,
      authorityHeld: 0,
      capacityHeld: 0,
      scoreHeld: 0,
    },
    {
      label: 'Personal news from saved search',
      produced: 2,
      authorityHeld: 1,
      capacityHeld: 0,
      scoreHeld: 0,
    },
  ]);
});

it('counts exact Pulse dispositions and excludes duplicates and legacy unverified holds', () => {
  const candidate = (
    id: number,
    evidence: Pick<PulseCandidateObservation, 'hold' | 'outcome'>,
  ): PulseCandidateObservation => ({
    key: id.toString(16).padStart(64, '0'),
    kind: 'event-lead',
    ...evidence,
  });
  const evidence = (elapsed: number, candidates: PulseCandidateObservation[]) =>
    pulseActivityEvidence.parse({ version: 1, recordedAt: new Date(+now + elapsed), candidates });
  const first = evidence(0, [
    candidate(1, { hold: 'min-gap' }),
    candidate(2, { hold: 'min-gap' }),
    candidate(3, { hold: null, outcome: 'invalid' }),
    candidate(4, { hold: 'ranking-score' }),
    candidate(5, { hold: null }),
    candidate(6, { hold: 'another-pulse-card' }),
    candidate(7, { hold: 'daily-cap' }),
    candidate(8, { hold: 'daily-cap' }),
  ]);
  const later = evidence(1, [
    candidate(1, { hold: null, outcome: 'saved' }),
    candidate(2, { hold: null, outcome: 'already-said' }),
    candidate(7, { hold: null, outcome: 'unresolved' }),
  ]);
  const latest = evidence(2, [
    candidate(1, { hold: null, outcome: 'already-said' }),
    candidate(4, { hold: 'ranking-score' }),
  ]);
  expect(pulseCandidateActivityView([latest, first, later])).toEqual([
    {
      label: 'Upcoming events',
      produced: 7,
      invalid: 1,
      unresolved: 3,
      held: [
        { label: 'Ranking score', count: 1 },
        { label: 'Daily Pulse limit', count: 1 },
      ],
    },
  ]);
  expect(() => evidence(0, [candidate(1, { hold: 'daily-cap', outcome: 'saved' })])).toThrow();
});

it('separates record-only claims and deduplicates occurrences backed by Chat', async () => {
  const rows = [
    { ...upcoming, hasSavedNotice: false },
    upcoming,
    upcoming,
    { momentKey: 'watchdog', kind: 'watchdog-outage', hasSavedNotice: false },
    { momentKey: 'legacy', kind: 'unknown-kind', hasSavedNotice: false },
    { momentKey: 'still-saved', kind: 'unknown-kind', hasSavedNotice: true },
    { momentKey: 'trip', kind: 'trip-pack', hasSavedNotice: true },
    { momentKey: 'thanksgiving', kind: 'thanksgiving-pack', hasSavedNotice: true },
    { momentKey: 'school', kind: 'school-form-deadline', hasSavedNotice: false },
    { momentKey: 'invitation', kind: 'rsvp-pending', hasSavedNotice: true },
  ];
  expect(await savedPulseDeliveriesView(async () => rows, 'owner', now)).toEqual({
    delivered: 5,
    recordOnly: 3,
    byKind: [
      { label: 'School form deadlines', delivered: 0, recordOnly: 1 },
      { label: 'RSVP reminders', delivered: 1, recordOnly: 0 },
      { label: 'Upcoming events', delivered: 1, recordOnly: 0 },
      { label: 'Thanksgiving plans', delivered: 1, recordOnly: 0 },
      { label: 'Trip plans', delivered: 1, recordOnly: 0 },
      { label: 'Watchdog outage', delivered: 0, recordOnly: 1 },
      { label: 'Other proactive kinds', delivered: 1, recordOnly: 1 },
    ],
  });
});

it('returns zero for a complete empty read and rejects incomplete or contradictory reads', async () => {
  expect(await savedPulseDeliveriesView(async () => [], 'owner', now)).toEqual({
    delivered: 0,
    recordOnly: 0,
    byKind: [],
  });
  await expect(
    savedPulseDeliveriesView(
      async () => [upcoming, { ...upcoming, kind: 'mail-action' }],
      'owner',
      now,
    ),
  ).rejects.toThrow('Conflicting Pulse kinds');
  await expect(
    savedPulseDeliveriesView(
      async () => Array(pulseDeliveryReadLimit + 1).fill(upcoming),
      'owner',
      now,
    ),
  ).rejects.toThrow('exceeded its bound');
});
