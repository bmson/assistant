import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ownerLocalDay } from './nudge-policy.js';
import type { Records } from './records.js';
import {
  type CadenceRead,
  rankWeeklyReconnects,
  weeklyReconnectCapacity,
} from './relationship-cadence.js';

export const WEEKLY_RECONNECT_SCHEDULE = {
  name: 'weekly-reconnect',
  cron: '0 10 * * 0',
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'reconnect.weekly' },
} as const;
export const WEEKLY_RECONNECT_TEMPLATE_KEY = `assistant.schedule.${WEEKLY_RECONNECT_SCHEDULE.name}`;

const weeklyReconnectSnoozeMs = 24 * 60 * 60 * 1000;
const instant = z.iso.datetime();
const suggestion = z.object({
  personId: z.string().min(1),
  elapsedDays: z.number().int().nonnegative(),
  reconnectEveryDays: z.number().int().positive(),
  sourceRef: z.string().min(1),
  sourceKind: z.enum(['email', 'calendar', 'message']).optional(),
  occurredAt: instant,
  ownerReported: z.literal(true).optional(),
  status: z.enum(['pending', 'accepted', 'snoozed', 'never']),
  version: z.number().int().nonnegative(),
  snoozedUntil: instant.nullable(),
});

export const weeklyReconnectState = z.object({
  enabledSince: instant.nullable(),
  consentVersion: z.number().int().nonnegative(),
  never: z.array(z.string().min(1)),
  batch: z
    .object({
      week: z.iso.date(),
      occurrenceId: z.string().min(1),
      asOf: instant,
      coverage: z.object({
        email: z.enum(['outside_permission', 'unavailable', 'observed_only']),
        calendar: z.enum(['outside_permission', 'unavailable', 'observed_only']),
        message: z.enum(['outside_permission', 'unavailable', 'observed_only']),
      }),
      suggestions: z.array(suggestion).max(weeklyReconnectCapacity),
      candidateCounts: z
        .strictObject({
          produced: z.number().int().nonnegative(),
          consentVersion: z.number().int().nonnegative(),
        })
        .optional()
        .catch(undefined),
      noModelDispatch: z
        .strictObject({
          taskId: z.string().min(1),
          digest: z.string().regex(/^[a-f0-9]{64}$/u),
        })
        .optional()
        .catch(undefined),
    })
    .nullable(),
});

export type WeeklyReconnectState = z.infer<typeof weeklyReconnectState>;
export type WeeklyReconnectSuggestion = z.infer<typeof suggestion>;

/** Bind the scheduled writer to the immutable saved slice. Owner decisions may change later. */
export function weeklyReconnectPublicationDigest(
  agentId: string,
  consentVersion: number,
  taskId: string,
  batch: NonNullable<WeeklyReconnectState['batch']>,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        agentId,
        consentVersion,
        taskId,
        batch.week,
        batch.occurrenceId,
        batch.asOf,
        [batch.coverage.email, batch.coverage.calendar, batch.coverage.message],
        batch.suggestions.map((row) => [
          row.personId,
          row.elapsedDays,
          row.reconnectEveryDays,
          row.sourceRef,
          row.sourceKind ?? 'email',
          row.occurredAt,
          row.ownerReported ?? false,
        ]),
      ]),
    )
    .digest('hex');
}
/** Latest saved batch state only. Accept and Never have no action timestamp. */
export function weeklyReconnectDispositionCounts(
  batch: NonNullable<WeeklyReconnectState['batch']>,
  never: readonly string[],
  updatedAt: number | undefined,
  asOf: Date,
) {
  const publishedAt = Date.parse(batch.asOf);
  if (
    updatedAt === undefined ||
    !Number.isFinite(updatedAt) ||
    !Number.isFinite(publishedAt) ||
    !Number.isFinite(+asOf) ||
    updatedAt < publishedAt ||
    updatedAt >= +asOf
  )
    return null;

  const counts = { accepted: 0, snoozed: 0, never: 0 };
  const muted = new Set(never);
  for (const row of batch.suggestions) {
    const observedAt = Date.parse(row.occurredAt);
    const ownerReportedMessage = row.sourceKind === 'message' && row.ownerReported === true;
    if (
      !Number.isFinite(observedAt) ||
      observedAt > publishedAt ||
      (row.ownerReported === true && !ownerReportedMessage) ||
      (!ownerReportedMessage && batch.coverage[row.sourceKind ?? 'email'] !== 'observed_only') ||
      muted.has(row.personId) !== (row.status === 'never')
    )
      return null;

    if (row.status === 'pending') {
      if (row.version !== 0 || row.snoozedUntil !== null) return null;
      continue;
    }
    if (row.version < 1) return null;
    if (row.status === 'snoozed') {
      if (row.snoozedUntil === null) return null;
      const decidedAt = Date.parse(row.snoozedUntil) - weeklyReconnectSnoozeMs;
      if (!Number.isFinite(decidedAt) || decidedAt < publishedAt || decidedAt > updatedAt)
        return null;
    } else if (row.snoozedUntil !== null) {
      return null;
    }
    counts[row.status]++;
  }
  return counts;
}

export type WeeklyReconnectOccurrence = {
  scheduleId: string;
  occurrenceId: string;
  dueAt: Date;
  taskId?: string;
};

export interface WeeklyReconnectRepository {
  readWeekly(now: Date): Promise<WeeklyReconnectView>;
  updateWeekly(
    command: WeeklyReconnectCommand,
    now: Date,
  ): Promise<{ ok: boolean; view: WeeklyReconnectView }>;
  produce(occurrence: WeeklyReconnectOccurrence, now: Date): Promise<'saved' | 'quiet' | 'skipped'>;
}

export function readWeeklyReconnectState(value: unknown): WeeklyReconnectState {
  return value == null
    ? { enabledSince: null, consentVersion: 0, never: [], batch: null }
    : weeklyReconnectState.parse(value);
}

/** A week begins on Sunday in the owner's civil calendar. */
export function reconnectWeek(timeZone: string, now: Date): string {
  const civil = new Date(`${ownerLocalDay(timeZone, now)}T00:00:00Z`);
  civil.setUTCDate(civil.getUTCDate() - civil.getUTCDay());
  return civil.toISOString().slice(0, 10);
}

export function reconnectOccurrenceIsCurrent(
  schedule: Records['schedules'] | undefined,
  occurrence: WeeklyReconnectOccurrence,
  timeZone: string,
  now: Date,
): boolean {
  const due = occurrence.dueAt;
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(due);
  const part = (type: string) => local.find((entry) => entry.type === type)?.value;
  return Boolean(
    schedule?.enabled &&
      schedule.id === occurrence.scheduleId &&
      schedule.name === WEEKLY_RECONNECT_SCHEDULE.name &&
      schedule.cron === WEEKLY_RECONNECT_SCHEDULE.cron &&
      schedule.seedTemplateKey === WEEKLY_RECONNECT_TEMPLATE_KEY &&
      (schedule.taskTemplate as { job?: string } | null)?.job ===
        WEEKLY_RECONNECT_SCHEDULE.taskTemplate.job &&
      occurrence.occurrenceId === `schedule:${schedule.id}:${due.toISOString()}` &&
      due <= now &&
      due.getUTCSeconds() === 0 &&
      due.getUTCMilliseconds() === 0 &&
      part('weekday') === 'Sun' &&
      part('hour') === '10' &&
      part('minute') === '00' &&
      schedule.lastRunAt &&
      schedule.lastRunAt >= due &&
      schedule.lastRunAt <= now &&
      schedule.nextRunAt &&
      schedule.nextRunAt > now &&
      reconnectWeek(timeZone, now) === reconnectWeek(timeZone, due),
  );
}

export function buildReconnectBatch(
  state: WeeklyReconnectState,
  read: CadenceRead,
  occurrenceId: string,
  includeCandidateCounts = false,
): NonNullable<WeeklyReconnectState['batch']> {
  const excluded = new Set(state.never);
  const evidence = new Map(
    read.people.map((person) => [person.personId, person.lastObservedContact]),
  );
  const repeatedEvidence = new Set<string>();
  for (const previous of state.batch?.suggestions ?? []) {
    if (previous.snoozedUntil && previous.snoozedUntil > read.asOf) excluded.add(previous.personId);
    const current = evidence.get(previous.personId);
    if (
      current?.sourceKind === (previous.sourceKind ?? 'email') &&
      current.sourceRef === previous.sourceRef &&
      current.occurredAt === previous.occurredAt &&
      current.ownerReported === previous.ownerReported
    )
      repeatedEvidence.add(previous.personId);
  }
  const people = read.people.filter((person) => !excluded.has(person.personId));
  const ranked = rankWeeklyReconnects({ ...read, people }, repeatedEvidence);
  return {
    week: reconnectWeek(read.timeZone, new Date(read.asOf)),
    asOf: read.asOf,
    occurrenceId,
    coverage: read.coverage,
    ...(includeCandidateCounts && !Object.values(read.coverage).includes('unavailable')
      ? { candidateCounts: { produced: ranked.length, consentVersion: state.consentVersion } }
      : {}),
    suggestions: ranked.slice(0, weeklyReconnectCapacity).flatMap((person) => {
      const observed = evidence.get(person.personId);
      return observed
        ? [
            {
              personId: person.personId,
              elapsedDays: person.elapsedDays,
              reconnectEveryDays: person.reconnectEveryDays,
              sourceRef: observed.sourceRef,
              ...(observed.sourceKind !== 'email' ? { sourceKind: observed.sourceKind } : {}),
              occurredAt: observed.occurredAt,
              ...(observed.ownerReported ? { ownerReported: true as const } : {}),
              status: 'pending',
              version: 0,
              snoozedUntil: null,
            },
          ]
        : [];
    }),
  };
}

export const weeklyReconnectCommand = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('consent'),
    enabled: z.boolean(),
    version: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('decision'),
    week: z.iso.date(),
    personId: z.uuid(),
    version: z.number().int().nonnegative(),
    decision: z.enum(['accepted', 'snoozed', 'never']),
  }),
]);

export type WeeklyReconnectCommand = z.infer<typeof weeklyReconnectCommand>;

export type WeeklyReconnectView = {
  available: boolean;
  enabled: boolean;
  consentVersion: number;
  week: string | null;
  timeZone: string;
  coverage: CadenceRead['coverage'] | null;
  suggestions: Array<
    Omit<WeeklyReconnectSuggestion, 'sourceRef' | 'occurredAt'> & {
      name: string;
      actionable: boolean;
    }
  >;
};

function currentBatch(state: WeeklyReconnectState, timeZone: string, now: Date) {
  const batch = state.batch;
  return state.enabledSince &&
    batch &&
    batch.asOf >= state.enabledSince &&
    batch.week === reconnectWeek(timeZone, now)
    ? batch
    : null;
}

export function weeklyReconnectNeedsEvidence(
  state: WeeklyReconnectState,
  timeZone: string,
  now: Date,
) {
  return Boolean(currentBatch(state, timeZone, now)?.suggestions.length);
}

function stillGrounded(
  suggestion: WeeklyReconnectSuggestion,
  people: ReadonlyMap<string, CadenceRead['people'][number]>,
) {
  const person = people.get(suggestion.personId);
  return person?.evidence === 'observed' &&
    person.lastObservedContact?.sourceKind === (suggestion.sourceKind ?? 'email') &&
    person.lastObservedContact.sourceRef === suggestion.sourceRef &&
    person.lastObservedContact.ownerReported === suggestion.ownerReported &&
    person.lastObservedContact.occurredAt === suggestion.occurredAt &&
    person.reconnectEveryDays === suggestion.reconnectEveryDays
    ? person
    : null;
}

function isActionable(
  item: Pick<WeeklyReconnectSuggestion, 'status' | 'snoozedUntil'>,
  asOf: string,
) {
  return (
    item.status === 'pending' ||
    (item.status === 'snoozed' && item.snoozedUntil !== null && item.snoozedUntil <= asOf)
  );
}

export function weeklyReconnectView(
  state: WeeklyReconnectState,
  timeZone: string,
  available: boolean,
  now: Date,
  cadence: CadenceRead | null,
): WeeklyReconnectView {
  const batch = available ? currentBatch(state, timeZone, now) : null;
  const people = new Map(cadence?.people.map((person) => [person.personId, person]));
  const asOf = now.toISOString();
  return {
    available,
    enabled: state.enabledSince !== null,
    consentVersion: state.consentVersion,
    week: batch?.week ?? null,
    timeZone,
    coverage: cadence?.coverage ?? batch?.coverage ?? null,
    suggestions: (batch?.suggestions ?? []).flatMap(({ sourceRef, occurredAt, ...item }) => {
      const person = stillGrounded({ sourceRef, occurredAt, ...item }, people);
      return person ? [{ ...item, name: person.name, actionable: isActionable(item, asOf) }] : [];
    }),
  };
}

export function updateWeeklyReconnect(
  state: WeeklyReconnectState,
  command: WeeklyReconnectCommand,
  timeZone: string,
  available: boolean,
  now: Date,
  cadence: CadenceRead | null,
): { ok: boolean; state: WeeklyReconnectState } {
  const unchanged = (ok: boolean) => ({ ok, state });
  const asOf = now.toISOString();
  if (command.kind === 'consent') {
    const enabled = state.enabledSince !== null;
    if (command.enabled === enabled)
      return unchanged(
        command.version === state.consentVersion || command.version + 1 === state.consentVersion,
      );
    if (command.version !== state.consentVersion || (command.enabled && !available))
      return unchanged(false);
    return {
      ok: true,
      state: {
        ...state,
        enabledSince: command.enabled ? asOf : null,
        consentVersion: state.consentVersion + 1,
      },
    };
  }
  const batch = available ? currentBatch(state, timeZone, now) : null;
  if (batch?.week !== command.week) return unchanged(false);
  const item = batch.suggestions.find((row) => row.personId === command.personId);
  if (!item) return unchanged(false);
  if (item.version === command.version + 1 && item.status === command.decision)
    return unchanged(true);
  const people = new Map(cadence?.people.map((person) => [person.personId, person]));
  if (item.version !== command.version || !isActionable(item, asOf) || !stillGrounded(item, people))
    return unchanged(false);

  const updated: WeeklyReconnectSuggestion = {
    ...item,
    status: command.decision,
    version: item.version + 1,
    snoozedUntil:
      command.decision === 'snoozed'
        ? new Date(now.getTime() + weeklyReconnectSnoozeMs).toISOString()
        : null,
  };
  return {
    ok: true,
    state: {
      ...state,
      never: command.decision === 'never' ? [...state.never, item.personId] : state.never,
      batch: {
        ...batch,
        suggestions: batch.suggestions.map((row) => (row === item ? updated : row)),
      },
    },
  };
}
