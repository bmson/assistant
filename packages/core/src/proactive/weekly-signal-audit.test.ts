import {
  WEEKLY_SIGNAL_AUDIT,
  type WeeklyAuditAuthority,
  type WeeklySignalAuditRepository,
  weeklyAuditScopeKey,
} from '@assistant/persistence';
import { describe, expect, it, vi } from 'vitest';
import type { BriefingCalendarEvent } from '../workflow/briefing.js';
import { runWeeklySignalAudit, weeklyAuditEventRevision } from './weekly-signal-audit.js';

const agentId = '43cba67b-e873-4c0a-a6af-031f1217e7d5';
const authority: WeeklyAuditAuthority = {
  scheduleId: '58100aa9-bced-46d6-8ea6-0fed6aff81a2',
  grant: {
    revision: '90c629cb-3572-4aed-bbe0-92f5c6d1cfe9',
    accountId: 'synthetic-account',
    calendarId: 'synthetic-calendar',
    timeZone: 'UTC',
    enrolledAt: '2026-10-01T00:00:00Z',
  },
};
const occurrenceId = `schedule:${authority.scheduleId}:2026-11-02T09:00:00.000Z`;
const task = {
  id: '1cfb7e1f-e154-44e6-9090-c8750522585a',
  agentId,
  type: 'scheduled',
  trust: 'assistant',
  leaseToken: 'test-lease',
  externalEventId: occurrenceId,
  trigger: {
    source: 'schedule',
    payload: {
      schedule: WEEKLY_SIGNAL_AUDIT.name,
      scheduleId: authority.scheduleId,
      occurrenceId,
    },
  },
};
const link = {
  momentId: '2e5c93bf-d9cb-4e17-9856-6ae4794444a2',
  messageId: 'bca58d82-175d-4e38-9d7d-ea89b6356e5d',
};
const event: BriefingCalendarEvent = {
  eventId: 'synthetic-id',
  calendarId: authority.grant.calendarId,
  recurringEventId: 'synthetic-series',
  originalStartTime: '2026-10-28T19:00:00Z',
  calendar: 'Synthetic calendar',
  summary: 'Synthetic appointment',
  start: '2026-10-28T20:00:00Z',
  end: '2026-10-28T21:00:00Z',
  allDay: false,
  status: 'confirmed',
  location: 'Fixture venue',
  ownerParticipation: { identityVerified: true, basis: 'attendee-email', status: 'accepted' },
};

describe('weekly audit matching', () => {
  it.each([
    { name: 'sparse', cadence: 20, minutes: [20], misses: 0 },
    { name: 'duplicate', cadence: 20, minutes: [20, 40, 40], misses: 0 },
    { name: 'off-cadence', cadence: 20, minutes: [20, 41], misses: 0 },
    { name: 'extra off-cadence', cadence: 20, minutes: [20, 30, 40], misses: 0 },
    { name: 'without an authorized cadence', cadence: undefined, minutes: [20, 40], misses: 0 },
    { name: 'exact 20-minute slots', cadence: 20, minutes: [20, 40], misses: 1 },
    { name: 'exact 10-minute slots', cadence: 10, minutes: [20, 30, 40, 50], misses: 1 },
  ] as const)('classifies a trace with $name', async ({ cadence, minutes, misses }) => {
    const scopedAuthority: WeeklyAuditAuthority = {
      ...authority,
      grant: { ...authority.grant, ...(cadence ? { pulseCadence: cadence } : {}) },
    };
    const file = vi.fn<WeeklySignalAuditRepository['file']>().mockResolvedValue(true);
    const store: WeeklySignalAuditRepository = {
      authority: async () => scopedAuthority,
      receipts: async () => [],
      file,
      listReports: async () => [],
    };
    await runWeeklySignalAudit(store, task, async () => ({
      scopeKey: weeklyAuditScopeKey(agentId, scopedAuthority),
      coverage: 'complete',
      observations: [
        {
          event,
          observedAt: new Date('2026-10-28T18:00:00Z'),
          trace: {
            complete: true,
            revision: weeklyAuditEventRevision(event),
            ticks: minutes.map((minute) => ({
              at: new Date(Date.UTC(2026, 9, 28, 19, minute)),
              result: 'selection' as const,
            })),
          },
        },
      ],
    }));
    expect(file.mock.calls[0]?.[2]).toMatchObject({
      eligible: 1,
      misses,
      unresolved: 1 - misses,
      top: misses ? [{ stage: 'selection' }] : [],
    });
  });

  it('ignores a same-key notice from a different material revision and a partial trace', async () => {
    const file = vi.fn<WeeklySignalAuditRepository['file']>().mockResolvedValue(true);
    const receipts = vi.fn<WeeklySignalAuditRepository['receipts']>().mockResolvedValue([]);
    const differentRevision = { ...event, location: 'Former fixture venue' };
    const store: WeeklySignalAuditRepository = {
      authority: async () => authority,
      receipts,
      file,
      listReports: async () => [],
    };
    await runWeeklySignalAudit(store, task, async () => ({
      scopeKey: weeklyAuditScopeKey(agentId, authority),
      coverage: 'complete',
      observations: [
        {
          event: differentRevision,
          observedAt: new Date('2026-10-28T17:00:00Z'),
          notices: [{ ...link, revision: weeklyAuditEventRevision(differentRevision) }],
        },
        {
          event,
          observedAt: new Date('2026-10-28T18:00:00Z'),
          notices: [{ ...link, revision: weeklyAuditEventRevision(differentRevision) }],
          trace: {
            complete: false,
            revision: weeklyAuditEventRevision(event),
            ticks: [
              {
                at: new Date('2026-10-28T19:40:00Z'),
                result: 'selection',
              },
            ],
          },
        },
      ],
    }));
    expect(receipts).toHaveBeenCalledWith(agentId, []);
    expect(file.mock.calls[0]?.[2]).toMatchObject({
      eligible: 1,
      delivered: 0,
      misses: 0,
      unresolved: 1,
    });
  });

  it('counts a verified late notice as a timing miss', async () => {
    const file = vi.fn<WeeklySignalAuditRepository['file']>().mockResolvedValue(true);
    const store: WeeklySignalAuditRepository = {
      authority: async () => authority,
      receipts: async () => [
        {
          ...link,
          key: `event-lead:${event.eventId}:${event.start}`,
          deliveredAt: new Date(event.start),
        },
      ],
      file,
      listReports: async () => [],
    };
    await runWeeklySignalAudit(store, task, async () => ({
      scopeKey: weeklyAuditScopeKey(agentId, authority),
      coverage: 'complete',
      observations: [
        {
          event,
          observedAt: new Date('2026-10-28T18:00:00Z'),
          notices: [{ ...link, revision: weeklyAuditEventRevision(event) }],
        },
      ],
    }));
    expect(file.mock.calls[0]?.[2]).toMatchObject({
      misses: 1,
      delivered: 0,
      top: [{ stage: 'timing', deadline: '2026-10-28T20:00:00.000Z' }],
    });
  });
});
