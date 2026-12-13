import { pulseDeliveryReadLimit } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { savedPulseDeliveriesView } from './pulse-deliveries.js';

const now = new Date('2026-12-03T12:00:00Z');
const upcoming = { momentKey: 'event-lead:test', kind: 'event-lead', hasSavedNotice: true };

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
