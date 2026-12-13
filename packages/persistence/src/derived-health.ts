import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nextCivilDay } from './evening-look-ahead.js';
import { scoreEligibleMoment } from './moment-framework.js';
import { ownerLocalDay, ownerLocalMinutes } from './nudge-policy.js';
import { civilMidnight } from './phone-calendar-sharing.js';

export const derivedHealthKinds = ['sleepWake', 'steps', 'workouts'] as const;
export const derivedHealthKind = z.enum(derivedHealthKinds);
export type DerivedHealthKind = z.infer<typeof derivedHealthKind>;

const minute = z.number().int().min(0).max(1439);
export const dailyHealthSummary = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('sleepWake'),
      sleepStartMinute: minute.nullable(),
      sleepEndMinute: minute.nullable(),
      asleepMinutes: z.number().int().min(0).max(1440).nullable(),
      wakeMinute: minute.nullable(),
    })
    .refine((summary) =>
      Object.entries(summary).some(([key, value]) => key !== 'kind' && value !== null),
    ),
  z.strictObject({ kind: z.literal('steps'), count: z.number().int().min(0).max(100_000) }),
  z
    .strictObject({
      kind: z.literal('workouts'),
      count: z.number().int().min(0).max(100),
      minutes: z.number().int().min(0).max(1440),
    })
    .refine(({ count, minutes }) => (count === 0) === (minutes === 0)),
]);

export type DailyHealthSummary = z.infer<typeof dailyHealthSummary>;
const identity = z.strictObject({ ownerId: z.uuid(), scope: z.string().regex(/^[a-f0-9]{64}$/) });
export const healthConsentCommand = identity
  .extend({
    kind: derivedHealthKind,
    enabled: z.boolean(),
    revision: z.uuid().nullable(),
    operationId: z.uuid(),
    cancelOperationId: z.uuid().optional(),
    briefingEnabled: z.boolean().optional(),
  })
  .refine((command) => !command.enabled || command.cancelOperationId === undefined)
  .refine(
    (command) =>
      command.briefingEnabled === undefined ||
      (command.kind === 'sleepWake' && (command.enabled || !command.briefingEnabled)),
  );

export const healthSummaryCommand = identity.extend({
  revision: z.uuid(),
  date: z.iso.date(),
  summary: dailyHealthSummary,
});

export type HealthConsentCommand = z.infer<typeof healthConsentCommand>;
export type HealthSummaryCommand = z.infer<typeof healthSummaryCommand>;

const storedSummary = z.strictObject({
  date: z.iso.date(),
  expiresAt: z.iso.datetime(),
  receivedAt: z.iso.datetime().optional(),
  summary: dailyHealthSummary,
});
const consent = z.strictObject({
  enabled: z.boolean(),
  operationId: z.uuid(),
  revision: z.uuid(),
  briefingEnabled: z.literal(true).optional(),
});
export const derivedHealthRecord = z.strictObject({
  scope: identity.shape.scope,
  publisher: z.string().min(1).max(80),
  revision: z.uuid(),
  consent: z.partialRecord(derivedHealthKind, consent),
  summaries: z.array(storedSummary).max(93),
  earlyBriefing: z
    .strictObject({
      occurrenceId: z.string().max(150),
      consentRevision: z.uuid(),
      expiresAt: z.iso.datetime(),
    })
    .optional(),
});
export type DerivedHealthRecord = z.infer<typeof derivedHealthRecord>;

export const WAKE_WINDOW_MS = 15 * 60_000;

function uniqueSleepInstant(day: string, minute: number, timeZone: string) {
  // Try both clock-change offsets. Repeated or skipped civil minutes are ambiguous.
  const dayStarts = new Set([
    civilMidnight(day, timeZone),
    civilMidnight(nextCivilDay(day), timeZone) - 86_400_000,
  ]);
  const matches = [...dayStarts]
    .map((start) => new Date(start + minute * 60_000))
    .filter(
      (at) => ownerLocalDay(timeZone, at) === day && ownerLocalMinutes(timeZone, at) === minute,
    );
  return matches.length === 1 ? matches[0] : undefined;
}

function timelySleepObservation(record: DerivedHealthRecord, timeZone: string, now: Date) {
  const day = ownerLocalDay(timeZone, now);
  const entry = record.summaries.find(
    ({ date, summary }) => date === day && summary.kind === 'sleepWake',
  );
  if (
    !entry?.receivedAt ||
    entry.summary.kind !== 'sleepWake' ||
    entry.summary.wakeMinute === null ||
    Date.parse(entry.expiresAt) <= +now
  )
    return null;
  const wake = uniqueSleepInstant(day, entry.summary.wakeMinute, timeZone);
  const receipt = Date.parse(entry.receivedAt);
  if (!wake || receipt < +wake || receipt - +wake > WAKE_WINDOW_MS || receipt > +now) return null;
  return { entry, summary: entry.summary, estimatedWakeAt: wake };
}

export function timelySleepSummary(record: DerivedHealthRecord, timeZone: string, now: Date) {
  const observed = timelySleepObservation(record, timeZone, now);
  return observed
    ? {
        estimatedWakeAt: observed.estimatedWakeAt,
        asleepMinutes: observed.summary.asleepMinutes,
        observationKey: createHash('sha256').update(JSON.stringify(observed.entry)).digest('hex'),
      }
    : null;
}

export function earlyBriefingGrant(value: unknown, occurrenceId: string, now: Date) {
  const parsed = derivedHealthRecord.safeParse(value);
  if (!parsed.success) return null;
  const grant = parsed.data.consent.sleepWake;
  const claim = parsed.data.earlyBriefing;
  return grant?.enabled &&
    grant.briefingEnabled &&
    claim?.occurrenceId === occurrenceId &&
    claim.consentRevision === grant.revision &&
    Date.parse(claim.expiresAt) > +now
    ? { revision: grant.revision, publisher: parsed.data.publisher, scope: parsed.data.scope }
    : null;
}

export type PrivateEarlyBriefing = {
  scope: string;
  consentRevision: string;
  publisher: string;
  timeZone: string;
  observationKey: string;
  expiresAt: Date;
};

export function savePrivateEarlyBriefing(
  value: unknown,
  claim: PrivateEarlyBriefing,
  occurrenceId: string,
  now: Date,
): DerivedHealthRecord | null {
  const parsed = derivedHealthRecord.safeParse(value);
  if (!parsed.success) return null;
  const state = parsed.data;
  const grant = state.consent.sleepWake;
  if (
    state.scope !== claim.scope ||
    state.publisher !== claim.publisher ||
    !grant?.enabled ||
    !grant.briefingEnabled ||
    grant.revision !== claim.consentRevision ||
    timelySleepSummary(state, claim.timeZone, now)?.observationKey !== claim.observationKey ||
    !(claim.expiresAt > now) ||
    +claim.expiresAt - +now > 86_400_000
  )
    return null;
  return {
    ...state,
    earlyBriefing: {
      occurrenceId,
      consentRevision: grant.revision,
      expiresAt: claim.expiresAt.toISOString(),
    },
  };
}

export interface DerivedHealthRepository {
  transact<T>(
    ownerId: string,
    observe: (
      state: DerivedHealthRecord | null,
      privacyGeneration: string | null,
      shortNightEnabled: boolean,
    ) => {
      result: T;
      next?: DerivedHealthRecord | null;
    },
    options?: { readShortNightPreference: true },
  ): Promise<T>;
}

export function derivedHealthScope(
  installationId: string,
  sandbox: string,
  generation: string | null,
) {
  return createHash('sha256')
    .update(JSON.stringify([installationId, sandbox, generation]))
    .digest('hex');
}

export function ownerDerivedHealthScope(
  workspaceId: string,
  timeZone: string,
  activation: string,
  generation: string | null,
) {
  return derivedHealthScope(JSON.stringify([workspaceId, timeZone]), activation, generation);
}

export type HealthContext = {
  ownerId: string;
  scope: string;
  publisher: string;
  timeZone: string;
  now: Date;
};

export function pruneDerivedHealth(state: DerivedHealthRecord | null, now: Date) {
  if (!state) return;
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid retention clock');
  const summaries = state.summaries.filter(
    ({ expiresAt }) => Date.parse(expiresAt) > now.getTime(),
  );
  const { earlyBriefing, ...rest } = state;
  const activeClaim = earlyBriefing && Date.parse(earlyBriefing.expiresAt) > +now;
  if (summaries.length !== state.summaries.length || (earlyBriefing && !activeClaim))
    return { ...rest, summaries, ...(activeClaim ? { earlyBriefing } : {}) };
}

function privateShortNightScore(
  record: DerivedHealthRecord,
  context: HealthContext,
  optedIn: boolean,
) {
  const grant = record.consent.sleepWake;
  if (!optedIn || !grant?.enabled || !grant.briefingEnabled) return 0;
  const { timeZone, now } = context;
  const observed = timelySleepObservation(record, timeZone, now);
  if (!observed) return 0;
  const { sleepStartMinute, sleepEndMinute, wakeMinute, asleepMinutes } = observed.summary;
  if (
    sleepStartMinute === null ||
    wakeMinute === null ||
    sleepEndMinute !== wakeMinute ||
    asleepMinutes === null ||
    asleepMinutes <= 0 ||
    asleepMinutes >= 6 * 60
  )
    return 0;

  const day = observed.entry.date;
  const startDay =
    sleepStartMinute > wakeMinute
      ? ownerLocalDay(timeZone, new Date(civilMidnight(day, timeZone) - 1))
      : day;
  const start = uniqueSleepInstant(startDay, sleepStartMinute, timeZone);
  const dayEnd = civilMidnight(nextCivilDay(day), timeZone);
  const wake = +observed.estimatedWakeAt;
  return scoreEligibleMoment('sleep-aware-nudge', {
    urgency: (dayEnd - +now) / (dayEnd - wake),
    confidence: start && wake - +start >= asleepMinutes * 60_000 ? 1 : 0,
    // The owner explicitly reopened this private read. It has no delivery history.
    novelty: 1,
    preference: Number(optedIn),
  });
}

export function readDerivedHealth(
  current: DerivedHealthRecord | null,
  context: HealthContext,
  shortNightEnabled = false,
) {
  const state = current?.scope === context.scope ? current : null;
  const ours = state?.publisher === context.publisher ? state : null;
  const active = (pruneDerivedHealth(ours, context.now) ?? ours)?.summaries ?? [];
  return {
    ownerId: context.ownerId,
    scope: context.scope,
    timeZone: context.timeZone,
    revision: state?.revision ?? null,
    ...(ours && privateShortNightScore(ours, context, shortNightEnabled) > 0
      ? { suggestLighterDay: true as const }
      : {}),
    kinds: derivedHealthKinds.map((kind) => {
      const grant = ours?.consent[kind];
      const latest = grant?.enabled
        ? active
            .filter((entry) => entry.summary.kind === kind)
            .toSorted((a, b) => b.date.localeCompare(a.date))[0]
        : undefined;
      return {
        kind,
        enabled: grant?.enabled ?? false,
        ...(kind === 'sleepWake'
          ? { briefingEnabled: grant?.enabled === true && grant.briefingEnabled === true }
          : {}),
        operationId: grant?.operationId ?? null,
        revision: grant?.revision ?? null,
        latest: latest
          ? { date: latest.date, expiresAt: latest.expiresAt, summary: latest.summary }
          : null,
      };
    }),
  };
}

export function changeDerivedHealthConsent(
  current: DerivedHealthRecord | null,
  context: HealthContext,
  command: HealthConsentCommand,
) {
  if (!healthConsentCommand.safeParse(command).success) return { result: null };
  const state = current?.scope === context.scope ? current : null;
  const ours = state?.publisher === context.publisher ? state : null;
  const cancelled =
    command.cancelOperationId !== undefined &&
    command.cancelOperationId === ours?.consent[command.kind]?.operationId;
  if (
    command.ownerId !== context.ownerId ||
    command.scope !== context.scope ||
    (!command.enabled && state && !ours) ||
    (command.revision !== (state?.revision ?? null) && !cancelled) ||
    Object.values(state?.consent ?? {}).some((grant) => grant.operationId === command.operationId)
  )
    return { result: null };
  const result = { operationId: command.operationId, revision: randomUUID() };
  const next: DerivedHealthRecord = {
    publisher: context.publisher,
    scope: context.scope,
    revision: result.revision,
    ...(command.kind !== 'sleepWake' &&
    ours?.earlyBriefing &&
    Date.parse(ours.earlyBriefing.expiresAt) > +context.now
      ? { earlyBriefing: ours.earlyBriefing }
      : {}),
    consent: {
      ...ours?.consent,
      [command.kind]: {
        enabled: command.enabled,
        ...(command.briefingEnabled ? { briefingEnabled: true } : {}),
        operationId: command.operationId,
        revision: result.revision,
      },
    },
    summaries: ((pruneDerivedHealth(ours, context.now) ?? ours)?.summaries ?? []).filter(
      (entry) => entry.summary.kind !== command.kind,
    ),
  };
  return { result, next };
}

export function writeDerivedHealthSummary(
  current: DerivedHealthRecord | null,
  context: HealthContext,
  command: HealthSummaryCommand,
): { result: boolean; next?: DerivedHealthRecord } {
  const parsed = healthSummaryCommand.safeParse(command);
  if (!parsed.success) return { result: false };
  const grant = current?.consent[command.summary.kind];
  if (
    !current ||
    current.scope !== context.scope ||
    current.publisher !== context.publisher ||
    command.scope !== context.scope ||
    command.ownerId !== context.ownerId ||
    !grant?.enabled ||
    grant.revision !== command.revision ||
    command.date > ownerLocalDay(context.timeZone, context.now)
  )
    return { result: false };

  const prior = current.summaries.find(
    (entry) => entry.date === command.date && entry.summary.kind === command.summary.kind,
  );
  // Use the day's first instant so late uploads and replay after pruning
  // cannot restart the retention clock.
  const expiry = civilMidnight(command.date, context.timeZone) + 30 * 86_400_000;
  if (context.now.getTime() >= expiry) return { result: false };
  if (prior && Date.parse(prior.expiresAt) <= context.now.getTime()) return { result: false };
  const next = pruneDerivedHealth(current, context.now) ?? current;
  const summary = parsed.data.summary;
  const replayed =
    prior && JSON.stringify(dailyHealthSummary.parse(prior.summary)) === JSON.stringify(summary);
  const { earlyBriefing, ...withoutClaim } = next;
  return {
    result: true,
    next: {
      ...withoutClaim,
      ...(earlyBriefing && (summary.kind !== 'sleepWake' || replayed) ? { earlyBriefing } : {}),
      summaries: [
        ...next.summaries.filter((entry) => entry !== prior),
        {
          date: command.date,
          expiresAt: prior?.expiresAt ?? new Date(expiry).toISOString(),
          ...(summary.kind === 'sleepWake'
            ? { receivedAt: (replayed && prior.receivedAt) || context.now.toISOString() }
            : {}),
          summary,
        },
      ],
    },
  };
}
