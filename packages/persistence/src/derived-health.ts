import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ownerLocalDay } from './nudge-policy.js';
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
  })
  .refine((command) => !command.enabled || command.cancelOperationId === undefined);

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
  summary: dailyHealthSummary,
});
const consent = z.strictObject({ enabled: z.boolean(), operationId: z.uuid(), revision: z.uuid() });
export const derivedHealthRecord = z.strictObject({
  scope: identity.shape.scope,
  publisher: z.string().min(1).max(80),
  revision: z.uuid(),
  consent: z.partialRecord(derivedHealthKind, consent),
  summaries: z.array(storedSummary).max(93),
});
export type DerivedHealthRecord = z.infer<typeof derivedHealthRecord>;

export interface DerivedHealthRepository {
  transact<T>(
    ownerId: string,
    observe: (
      state: DerivedHealthRecord | null,
      privacyGeneration: string | null,
    ) => {
      result: T;
      next?: DerivedHealthRecord | null;
    },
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
  if (summaries.length !== state.summaries.length) return { ...state, summaries };
}

export function readDerivedHealth(current: DerivedHealthRecord | null, context: HealthContext) {
  const state = current?.scope === context.scope ? current : null;
  const ours = state?.publisher === context.publisher ? state : null;
  const active = (pruneDerivedHealth(ours, context.now) ?? ours)?.summaries ?? [];
  return {
    ownerId: context.ownerId,
    scope: context.scope,
    timeZone: context.timeZone,
    revision: state?.revision ?? null,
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
        operationId: grant?.operationId ?? null,
        revision: grant?.revision ?? null,
        latest: latest ?? null,
      };
    }),
  };
}

export function changeDerivedHealthConsent(
  current: DerivedHealthRecord | null,
  context: HealthContext,
  command: HealthConsentCommand,
) {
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
    consent: {
      ...ours?.consent,
      [command.kind]: {
        enabled: command.enabled,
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
  return {
    result: true,
    next: {
      ...next,
      summaries: [
        ...next.summaries.filter((entry) => entry !== prior),
        {
          date: command.date,
          expiresAt: prior?.expiresAt ?? new Date(expiry).toISOString(),
          summary: command.summary,
        },
      ],
    },
  };
}
