import type { ReadPulseDeliveryClaims, ReadPulsePhoneHoldClaims } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { pulseDeliveriesView, pulsePhoneHoldsView } from './proactive-health.js';

const asOf = new Date('2026-11-26T19:00:00Z');

it('counts each claim key once and projects only fixed labels', async () => {
  const read = vi.fn<ReadPulseDeliveryClaims>(async () => [
    { momentKey: 'invoice-a', kind: 'bill-due' },
    { momentKey: 'invoice-a', kind: 'bill-due' },
    { momentKey: 'invoice-b', kind: 'bill-due' },
    { momentKey: 'opaque-legacy', kind: 'unrecognized-kind' },
    { momentKey: 'mail-a', kind: 'mail-action' },
  ]);

  expect(await pulseDeliveriesView(read, 'fixture-owner', asOf)).toEqual({
    total: 4,
    byKind: [
      { label: 'Mail actions', count: 1 },
      { label: 'Bills due', count: 2 },
      { label: 'Other Pulse deliveries', count: 1 },
    ],
  });
  expect(read).toHaveBeenCalledWith({
    agentId: 'fixture-owner',
    since: new Date('2026-11-25T19:00:00Z'),
    until: asOf,
    limit: 1001,
  });
});

it('allows zero only after a successful empty read', async () => {
  expect(await pulseDeliveriesView(async () => [], 'fixture-owner', asOf)).toEqual({
    total: 0,
    byKind: [],
  });
  expect(
    await pulseDeliveriesView(
      async () => {
        throw new Error('synthetic read failure');
      },
      'fixture-owner',
      asOf,
    ),
  ).toBeNull();
});

it('withholds incomplete or contradictory counts', async () => {
  expect(
    await pulseDeliveriesView(
      async ({ limit }) =>
        Array.from({ length: limit }, (_, index) => ({
          momentKey: String(index),
          kind: 'mail-action',
        })),
      'fixture-owner',
      asOf,
    ),
  ).toBeNull();
  expect(
    await pulseDeliveriesView(
      async () => [
        { momentKey: 'ambiguous', kind: 'mail-action' },
        { momentKey: 'ambiguous', kind: 'bill-due' },
      ],
      'fixture-owner',
      asOf,
    ),
  ).toBeNull();
});

it('counts only attributed policy holds and picks the earliest receipt per occurrence', async () => {
  const mail = { momentKey: 'synthetic-mail', kind: 'mail-action' };
  const event = { momentKey: 'synthetic-event', kind: 'event-lead' };
  const createdAt = new Date(asOf.getTime() - 3600_000);
  const read = vi.fn<ReadPulsePhoneHoldClaims>(async () => [
    { id: '04', createdAt, reason: 'daily-cap', moment: event },
    { id: '03', createdAt, reason: 'quiet-hours', moment: event },
    { id: '02', createdAt, reason: 'quiet-hours', moment: mail },
    { id: '01', createdAt: new Date(createdAt.getTime() - 1), reason: 'daily-cap', moment: mail },
    { id: '05', createdAt, reason: 'daily-cap', moment: null },
    {
      id: '07',
      createdAt,
      reason: 'sleep-window',
      moment: { momentKey: 'sleep', kind: 'bill-due' },
    },
    { id: '06', createdAt, reason: 'transport-failure', moment: { ...event, momentKey: 'failed' } },
  ]);
  expect(await pulsePhoneHoldsView(read, 'fixture-owner', asOf)).toEqual({
    total: 3,
    unlinked: [{ label: 'Daily alert limit', count: 1 }],
    byKind: [
      { label: 'Upcoming events', reasons: [{ label: 'Quiet hours', count: 1 }] },
      { label: 'Mail actions', reasons: [{ label: 'Daily alert limit', count: 1 }] },
      { label: 'Bills due', reasons: [{ label: 'Sleep window', count: 1 }] },
    ],
  });
  expect(read).toHaveBeenCalledWith({
    agentId: 'fixture-owner',
    since: new Date('2026-11-25T19:00:00Z'),
    until: asOf,
    limit: 1001,
  });
});

it('shows unavailable when the phone hold window cannot be read in full', async () => {
  expect(
    await pulsePhoneHoldsView(
      async ({ limit }) =>
        Array.from({ length: limit }, () => ({
          id: 'legacy',
          createdAt: asOf,
          reason: 'quiet-hours',
          moment: null,
        })),
      'fixture-owner',
      asOf,
    ),
  ).toBeNull();
  expect(
    await pulsePhoneHoldsView(
      async () => {
        throw new Error('synthetic failure');
      },
      'fixture-owner',
      asOf,
    ),
  ).toBeNull();
});
