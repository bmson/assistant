import { isModuleEnabled, loadConfig } from '@assistant/config';
import { getAgent } from '@assistant/core/chat';
import {
  assessProactiveCanaries,
  assessProactiveHealth,
  dailyBudgetHoldHealth,
  type ProactiveCanaries,
  type ProactiveHealth,
  proactiveCanaryProblems,
} from '@assistant/core/proactive/pipeline-health';
import {
  assertPostgresInstallationOwner,
  createPostgresCostRepository,
  type Db,
  postgresPulseCardRatings,
  postgresPulseDeliveryClaims,
  postgresPulsePhoneHoldClaims,
} from '@assistant/db';
import type {
  CostRepository,
  ProactiveCanaryRepository,
  ProactiveHealthRepository,
  ReadPulseCardRatings,
  ReadPulseDeliveryClaims,
  ReadPulsePhoneHoldClaims,
} from '@assistant/persistence';
import {
  commitmentClosedKind,
  curiosityPublicationKind,
  isPingSuppression,
  isPulseCardVerdict,
  pulseRatingKinds,
  scheduledRatingKinds,
} from '@assistant/persistence';
import { proactiveKindLabel } from './tasks/pulse-deliveries.js';

/**
 * "Is the assistant actually able to notice anything?" as a view model.
 *
 * Every proactive producer is self-silencing, which means a broken pipeline and
 * a quiet week look identical from the outside. This is the one surface that
 * tells them apart: what arrived, what was said, what reached the phone, and
 * the specific misconfigurations that would explain a zero.
 */
export interface ProactiveHealthView extends Omit<ProactiveHealth, 'lastMailAt'> {
  /** ISO string, or null — presentation never receives a Date. */
  lastMailAt: string | null;
  dailyBudgetHolds: Awaited<ReturnType<typeof dailyBudgetHoldHealth>>;
  /** Everything is arriving and reachable. */
  healthy: boolean;
}

export async function getProactiveHealth(db: Db): Promise<ProactiveHealthView> {
  const owner = (await getAgent(db)).id;
  return proactiveHealthView(db, owner, async () => {
    await assertPostgresInstallationOwner(db, owner);
    return createPostgresCostRepository(db).totals();
  });
}

export { dailyBudgetHoldHealth };

/** The same view over a portable counts repository, for the configured owner. */
export async function proactiveHealthView(
  storage: Db | ProactiveHealthRepository,
  agentId: string,
  readTotals: CostRepository['totals'],
): Promise<ProactiveHealthView> {
  const config = loadConfig();
  const [health, dailyBudgetHolds] = await Promise.all([
    assessProactiveHealth(storage, agentId, {
      ingestMode: config.EMAIL_INGEST_MODE,
      googleEnabled: isModuleEnabled(config, 'google'),
    }),
    dailyBudgetHoldHealth(readTotals),
  ]);
  const warnings = [...health.warnings];
  if (dailyBudgetHolds === 'at_threshold')
    warnings.push('Pending cost estimates hold exactly 25% of today’s budget.');
  if (dailyBudgetHolds === 'above_threshold')
    warnings.push(
      'Pending cost estimates hold over 25% of today’s budget. See Costs for the reserved amounts.',
    );
  if (dailyBudgetHolds === 'paused')
    warnings.push('The daily spending cap is zero. Work that needs a budget may pause.');
  if (dailyBudgetHolds === 'unavailable') warnings.push('Daily budget holds could not be checked.');
  return {
    ...health,
    dailyBudgetHolds,
    warnings,
    lastMailAt: health.lastMailAt?.toISOString() ?? null,
    healthy: warnings.length === 0,
  };
}

export async function proactiveCanaryView(
  repository: ProactiveCanaryRepository,
  ownerId: string,
  now: Date,
): Promise<{ canaries: ProactiveCanaries; warnings: string[] }> {
  const canaries = await assessProactiveCanaries(
    repository,
    ownerId,
    loadConfig(),
    now,
    'observer',
  );
  return { canaries, warnings: proactiveCanaryProblems(canaries).map(({ detail }) => detail) };
}

const pulseDeliveryLabels = {
  curiosity: 'Curiosity questions',
  'event-lead': 'Upcoming events',
  'conflict-proposal': 'Calendar conflicts to review',
  'mail-action': 'Mail actions',
  'practice-change': 'Practice changes',
  'bill-due': 'Bills due',
  'commitment-due': 'Commitments due',
  'situation-change': 'Plan needs review',
  'thanksgiving-pack': 'Thanksgiving plans',
  'trip-pack': 'Trip plans',
  'calendar-unverified': 'Unverified calendar changes',
  'calendar-cancelled': 'Calendar cancellations',
  'calendar-moved': 'Calendar moves',
  'calendar-declined': 'Declined calendar events',
  'watchdog-outage': 'Watchdog outage',
  other: 'Other Pulse deliveries',
} as const;

// Pulse admits at most six deliveries per rolling day. Leave headroom for imported
// claims while keeping a single, bounded read of the entire window.
const PULSE_DELIVERY_READ_LIMIT = 1000;

export async function pulseDeliveriesView(
  read: ReadPulseDeliveryClaims,
  agentId: string,
  asOf: Date,
): Promise<{ total: number; byKind: { label: string; count: number }[] } | null> {
  try {
    const rows = await read({
      agentId,
      since: new Date(asOf.getTime() - 24 * 60 * 60 * 1000),
      until: asOf,
      limit: PULSE_DELIVERY_READ_LIMIT + 1,
    });
    if (rows.length > PULSE_DELIVERY_READ_LIMIT) return null;

    const kindsByKey = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const { momentKey, kind } of rows) {
      if (typeof momentKey !== 'string' || !momentKey || typeof kind !== 'string' || !kind) {
        return null;
      }
      const existing = kindsByKey.get(momentKey);
      if (existing !== undefined) {
        if (existing !== kind) return null;
        continue;
      }
      kindsByKey.set(momentKey, kind);
      const bucket = Object.hasOwn(pulseDeliveryLabels, kind) ? kind : 'other';
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }

    return {
      total: kindsByKey.size,
      byKind: Object.entries(pulseDeliveryLabels).flatMap(([kind, label]) => {
        const count = counts.get(kind);
        return count === undefined ? [] : [{ label, count }];
      }),
    };
  } catch {
    return null;
  }
}

export function postgresPulseDeliveriesView(db: Db, agentId: string, asOf: Date) {
  return pulseDeliveriesView(postgresPulseDeliveryClaims(db), agentId, asOf);
}

const phoneHoldLabels = {
  'quiet-hours': 'Quiet hours',
  'sleep-window': 'Sleep window',
  'daily-cap': 'Daily alert limit',
} as const;

const phoneHoldKindLabels = {
  ...pulseDeliveryLabels,
  'scheduled-reminder': 'Scheduled reminders',
};

export async function pulsePhoneHoldsView(
  read: ReadPulsePhoneHoldClaims,
  agentId: string,
  asOf: Date,
): Promise<{
  total: number;
  unlinked?: { label: string; count: number }[];
  byKind: { label: string; reasons: { label: string; count: number }[] }[];
} | null> {
  try {
    const rows = await read({
      agentId,
      since: new Date(asOf.getTime() - 24 * 60 * 60 * 1000),
      until: asOf,
      limit: PULSE_DELIVERY_READ_LIMIT + 1,
    });
    if (rows.length > PULSE_DELIVERY_READ_LIMIT) return null;

    const kindsByKey = new Map<string, string>();
    const counts = new Map<string, Record<keyof typeof phoneHoldLabels, number>>();
    const holds = rows.filter((row) => row.moment && isPingSuppression(row.reason));
    if (
      holds.some(
        ({ createdAt, moment }) =>
          !Number.isFinite(createdAt.getTime()) ||
          typeof moment?.momentKey !== 'string' ||
          !moment.momentKey ||
          typeof moment.kind !== 'string' ||
          !moment.kind,
      )
    )
      return null;
    holds.sort(
      (left, right) =>
        left.createdAt.getTime() - right.createdAt.getTime() ||
        left.id.localeCompare(right.id, 'en'),
    );
    for (const { moment, reason } of holds) {
      if (!moment || !isPingSuppression(reason)) continue;
      const existing = kindsByKey.get(moment.momentKey);
      if (existing !== undefined) {
        if (existing !== moment.kind) return null;
        continue;
      }
      kindsByKey.set(moment.momentKey, moment.kind);
      const kind = Object.hasOwn(phoneHoldKindLabels, moment.kind) ? moment.kind : 'other';
      const byReason = counts.get(kind) ?? { 'quiet-hours': 0, 'sleep-window': 0, 'daily-cap': 0 };
      byReason[reason]++;
      counts.set(kind, byReason);
    }
    const unlinked = Object.entries(phoneHoldLabels).flatMap(([reason, label]) => {
      const count = rows.filter((row) => row.moment === null && row.reason === reason).length;
      return count ? [{ label, count }] : [];
    });
    return {
      total: kindsByKey.size,
      ...(unlinked.length ? { unlinked } : {}),
      byKind: Object.entries(phoneHoldKindLabels).flatMap(([kind, label]) => {
        const byReason = counts.get(kind);
        if (!byReason) return [];
        return [
          {
            label: kind === 'other' ? 'Other Pulse kinds' : label,
            reasons: Object.entries(phoneHoldLabels).flatMap(([reason, reasonLabel]) => {
              const count = byReason[reason as keyof typeof phoneHoldLabels];
              return count > 0 ? [{ label: reasonLabel, count }] : [];
            }),
          },
        ];
      }),
    };
  } catch {
    return null;
  }
}

export async function postgresPulsePhoneHoldsView(db: Db, asOf: Date) {
  const agentId = await assertPostgresInstallationOwner(db);
  return pulsePhoneHoldsView(postgresPulsePhoneHoldClaims(db), agentId, asOf);
}

export async function pulseCardRatingsView(
  read: ReadPulseCardRatings,
  agentId: string,
  asOf: Date,
) {
  try {
    const rows = await read({
      agentId,
      since: new Date(asOf.getTime() - 24 * 60 * 60 * 1000),
      until: asOf,
      limit: PULSE_DELIVERY_READ_LIMIT + 1,
    });
    if (rows.length > PULSE_DELIVERY_READ_LIMIT) return null;
    const counts = new Map<string, { eligible: number; rated: number; useful: number }>(
      [
        ...new Set([
          ...pulseRatingKinds,
          ...scheduledRatingKinds,
          commitmentClosedKind,
          curiosityPublicationKind,
          'calendar-reconnect',
        ]),
      ].map((kind) => [kind, { eligible: 0, rated: 0, useful: 0 }]),
    );
    const dismissals = new Map<string, number | null>();
    for (const row of rows) {
      if (row.dismissed === null) dismissals.set(row.kind, null);
      else if (row.dismissed && dismissals.get(row.kind) !== null)
        dismissals.set(row.kind, (dismissals.get(row.kind) ?? 0) + 1);
      if (row.verdict !== null && !isPulseCardVerdict(row.verdict)) return null;
      // The map is the complete list of kinds supported by this report.
      const bucket = counts.get(row.kind);
      if (!bucket) return null;
      bucket.eligible++;
      if (row.verdict !== null) bucket.rated++;
      if (row.verdict === 'useful') bucket.useful++;
    }
    return [...counts].flatMap(([kind, count]) =>
      count.eligible > 0 || kind === 'event-lead' || kind === 'bill-due'
        ? [
            {
              label: proactiveKindLabel(kind),
              ...count,
              ...(dismissals.has(kind) && { dismissed: dismissals.get(kind) }),
            },
          ]
        : [],
    );
  } catch {
    return null;
  }
}

export async function postgresPulseCardRatingsView(db: Db, asOf: Date) {
  const agentId = await assertPostgresInstallationOwner(db);
  return pulseCardRatingsView(postgresPulseCardRatings(db), agentId, asOf);
}
