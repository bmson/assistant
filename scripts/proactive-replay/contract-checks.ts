import { z } from 'zod';
import { birthdayReplay, birthdayReplayCase } from '../../apps/agent/src/proactive-replay-cases.js';
import type { ScoredReplayCase } from '../../apps/agent/src/proactive-replay-score.js';

const none = z.literal(0);
const one = z.literal(1);
const yes = z.literal(true);
const stage = (tick: { tick: string; at: string }, kind: string) =>
  z.object({
    tick: z.literal(tick.tick),
    scheduledAt: z.literal(tick.at),
    savedMessages: one,
    pushCalls: none,
    cards: z.tuple([
      z.object({
        kind: z.literal(kind),
        exactSource: yes,
        durableCard: yes,
        groundedCard: yes,
        elapsedMinutes: none,
      }),
    ]),
  });

const birthdayControls = Object.entries(birthdayReplayCase.ticks)
  .filter(([, tick]) => tick.deliveries === 0)
  .map(([name]) => name);

// Only retain allowlisted synthetic fields. Never copy arbitrary evidence files into the report.
const observations = {
  S02: z.object({
    expected: z.literal(4),
    delivered: z.literal(4),
    matched: z.literal(4),
    shippingLeadDays: z.literal(14),
    shippingDeadline: z.literal('2031-12-01'),
    birthdayOccurrence: z.literal('2031-12-15'),
    quietChecks: z
      .array(z.object({ tick: z.string().min(1), observations: one, violations: none }))
      .length(7)
      .refine((checks) => {
        const names = new Set(checks.map(({ tick }) => tick));
        return names.size === checks.length && birthdayControls.every((name) => names.has(name));
      }),
    deliveries: z.tuple([
      stage(birthdayReplay.weekly, 'gift-ship-by'),
      stage(birthdayReplay.dailyShip, 'gift-ship-by'),
      stage(birthdayReplay.prepare, 'birthday-preparation'),
      stage(birthdayReplay.wish, 'birthday-wish'),
    ]),
  }),
  S03: z.object({
    morning: z.object({
      elapsedMinutes: z.number().min(0).max(138),
      messages: one,
      reviews: one,
      exactOccurrenceCount: z.literal(2),
      privateTitleMasked: yes,
      namedDriverCount: none,
      pushCalls: none,
      pushOutboxRows: none,
    }),
    departure: z.object({
      elapsedMinutes: z.number().min(0).lt(1),
      messages: one,
      pushCalls: one,
      acknowledged: yes,
      exactOccurrenceCount: one,
    }),
  }),
  S06: z.object({
    use: z.literal('coverage'),
    workSelection: z.literal('work_free_busy'),
    visibility: z.literal('busy'),
    localDay: z.literal('2026-11-26'),
    timeZone: z.literal('America/Los_Angeles'),
    intervalCount: one,
    intervals: z.tuple([
      z.strictObject({
        start: z.literal('2026-11-27T04:05:00.000Z'),
        end: z.literal('2026-11-27T04:45:00.000Z'),
      }),
    ]),
    ownerBusyReads: one,
    participantBusyReads: one,
    eventDetailReads: none,
    expiredRows: none,
    revokedRows: none,
    providerReadsAfterDenial: none,
    separateBriefingGrantRetained: yes,
  }),
  S10: z.object({
    matched: z.literal(2),
    delivered: z.literal(2),
    quietViolations: none,
    morningMinutes: z.literal(62),
    morningCards: one,
    pushCalls: none,
    retryNotices: none,
  }),
  S18: z.object({
    variant: z.literal('provider-link'),
    originalScorePassed: yes,
    elapsedMinutes: z.tuple([z.literal(2880)]),
    savedReminderCount: one,
    exactProviderURLVerified: yes,
    retryAdditionalNotices: none,
    retryAdditionalOccurrences: none,
    withdrawnStatuses: z.tuple([z.literal('unavailable'), z.literal('unavailable')]),
    pendingApprovalDelta: none,
    outboundCalls: none,
  }),
  S19: z
    .object({
      exactSettledThread: yes,
      readOnlyCalendarWrites: none,
      readOnlyLogisticsSaved: z.literal(false),
      readOnlyApprovalRequests: none,
      redundantReplies: none,
      approvalBeforeWrite: yes,
      calendarWrites: one,
      calendarReadbacks: z.number().int().positive(),
      approvedExecutions: z.literal(2),
      attendees: none,
      logisticsRows: one,
      start: z.string().regex(/^\d{4}-12-\d{2}T14:30:00-08:00$/),
      end: z.string().regex(/^\d{4}-12-\d{2}T16:00:00-08:00$/),
    })
    .refine(({ start, end }) => Date.parse(end) - Date.parse(start) === 90 * 60_000),
};

type Signal = keyof typeof observations;
const conditions: Record<Signal, string> = {
  S02: 'Require the Sunday preview and the separate Monday ship-day reminder.',
  S03: 'Review the exact overlap with the private event masked. Verify the conference departure without assigning a driver.',
  S06: 'Open the busy comparison on demand with both grants and a Work selection. Check denial after expiry and revocation.',
  S10: 'Open the app at 07:44 and check both travel cards and the 07:45 retry.',
  S18: 'Supply a verified provider link, then withdraw it and reopen the saved action.',
  S19: 'After read-only review, explicitly request private logistics and approve a Calendar event without guests.',
};

// The party replay chooses a different December date each year. Bind the
// later approval to the saved invitation from the same driver and run.
function acceptedDate(thread: unknown): string | undefined {
  if (typeof thread !== 'string') return;
  try {
    const invitation = JSON.parse(thread)?.response?.invitationResponse;
    const day = z.iso.date().safeParse(invitation?.acceptedEvent?.eventDate);
    if (invitation?.responseStatus === 'accepted' && day.success) return day.data;
  } catch {
    return;
  }
}

export function checkReplayContracts(
  adapters: readonly { adapter: string; cases: readonly ScoredReplayCase[] }[],
  read: (file: string) => unknown,
) {
  const checks = (Object.keys(conditions) as Signal[]).map((id) => {
    const originalFor = (driver: string) => {
      const matches = adapters
        .filter((row) => row.adapter === driver)
        .flatMap((row) => row.cases.filter((entry) => entry.id === id));
      return matches.length === 1 ? matches[0] : undefined;
    };
    const baseline = ['postgres', 'firestore'].map((driver) => {
      const original = originalFor(driver);
      return {
        driver,
        result: !original ? 'missing' : original.passed ? 'pass' : 'fail',
        quiet: original?.quietViolations === 0,
      };
    });
    // S06 uses the storage-independent consent service, never a scheduled delivery.
    const receipts = (id === 'S06' ? ['service'] : ['postgres', 'firestore']).map((driver) => {
      const raw = read(`${driver}-${id}-contract.json`);
      const result = z
        .object({
          id: z.literal(id),
          driver: z.literal(driver),
          evidence:
            id === 'S19'
              ? observations.S19.refine(
                  ({ start }) =>
                    start.slice(0, 10) ===
                    acceptedDate(originalFor(driver)?.sourceEvidence?.settledThread),
                )
              : observations[id],
        })
        .safeParse(raw);
      return result.success
        ? { driver, status: 'verified', evidence: result.data.evidence }
        : { driver, status: raw === undefined ? 'missing' : 'invalid' };
    });
    return {
      id,
      condition: conditions[id],
      baseline,
      receipts,
      verified:
        baseline.every((entry) => entry.quiet) &&
        receipts.every((entry) => entry.status === 'verified'),
    };
  });
  return { version: 1, checks, complete: checks.every((entry) => entry.verified) };
}
