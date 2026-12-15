import { createHash } from 'node:crypto';
import { z } from 'zod';
import { momentReceiptId } from './moment-receipt.js';
import { awarenessTaskSchedule } from './proactive-awareness.js';
import { PULSE_SCHEDULE } from './proactive-canaries.js';
import { isPulseMomentKind } from './pulse-kind-preferences.js';
import type { Records } from './records.js';

export const pulseCandidateHoldReasons = [
  'another-pulse-card',
  'kind-disabled',
  'ranking-score',
  'daily-cap',
  'min-gap',
  'stale-source',
  'permission-revoked',
] as const;

export type PulseCandidateHold = (typeof pulseCandidateHoldReasons)[number];

export const pulseCandidateLimit = 256;

const candidate = z
  .strictObject({
    key: z.string().regex(/^[0-9a-f]{64}$/u),
    kind: z
      .string()
      .refine(
        (kind) =>
          isPulseMomentKind(kind) ||
          kind === 'conflict-proposal' ||
          kind === 'trip-pack' ||
          kind === 'thanksgiving-pack',
      ),
    hold: z.enum(pulseCandidateHoldReasons).nullable(),
    outcome: z.enum(['saved', 'already-said', 'invalid', 'unresolved']).optional(),
  })
  .refine(({ hold, outcome }) => hold === null || outcome === undefined);

export type PulseCandidateObservation = z.infer<typeof candidate>;

export const pulseActivityEvidence = z.strictObject({
  version: z.literal(1),
  recordedAt: z.date(),
  candidates: z.array(candidate).max(pulseCandidateLimit),
});

export type PulseActivityEvidence = z.infer<typeof pulseActivityEvidence>;

export function isScheduledPulseActivityTask(
  task: Pick<Records['tasks'], 'type' | 'trust' | 'trigger' | 'parentTaskId' | 'externalEventId'>,
): boolean {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { schedule?: unknown; scheduleId?: unknown; job?: unknown; occurrenceId?: unknown };
  } | null;
  const payload = trigger?.payload;
  return (
    task.type === 'scheduled' &&
    task.trust === 'assistant' &&
    !task.parentTaskId &&
    trigger?.source === 'schedule' &&
    typeof payload?.scheduleId === 'string' &&
    Boolean(payload.scheduleId) &&
    Boolean(task.externalEventId?.startsWith(`schedule:${payload.scheduleId}:`)) &&
    task.externalEventId === trigger.externalEventId &&
    task.externalEventId === payload.occurrenceId &&
    ((payload.job === 'pulse.check' && payload.schedule === PULSE_SCHEDULE) ||
      awarenessTaskSchedule(task) !== null)
  );
}

export type PulsePublicationTask = Pick<
  Records['tasks'],
  | 'agentId'
  | 'id'
  | 'type'
  | 'trust'
  | 'trigger'
  | 'parentTaskId'
  | 'externalEventId'
  | 'conversationId'
>;

/** The deterministic scheduled publisher and the cost reader independently
 * bind the same saved candidate. No source key or Chat identifier is copied
 * into task telemetry. */
export function pulseNoModelPublicationDigest(
  task: PulsePublicationTask,
  candidates: readonly PulseCandidateObservation[],
  saved: {
    kind: string;
    momentKey: string;
    messageId: string;
    conversationId: string;
    deliveredAt: Date;
    observationFence: string | null;
  },
): string | null {
  const occurrence = task.externalEventId;
  if (!occurrence || task.conversationId || !isScheduledPulseActivityTask(task)) return null;
  const trigger = task.trigger as { payload: { scheduleId: string; taintedOrigin?: unknown } };
  const prefix = `schedule:${trigger.payload.scheduleId}:`;
  const due = new Date(occurrence.slice(prefix.length));
  if (
    trigger.payload.taintedOrigin ||
    !Number.isFinite(+due) ||
    occurrence !== prefix + due.toISOString() ||
    !Number.isFinite(+saved.deliveredAt) ||
    !saved.messageId ||
    !saved.conversationId
  )
    return null;
  const key = momentReceiptId(task.agentId, saved.momentKey);
  const winners = candidates.filter((candidate) => candidate.outcome === 'saved');
  const [winner] = winners;
  if (
    winners.length !== 1 ||
    winner?.kind !== saved.kind ||
    winner.hold !== null ||
    winner.key !== key ||
    candidates.filter((candidate) => candidate.key === key).length !== 1
  )
    return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'pulse:no-model:v1',
        task.agentId,
        task.id,
        occurrence,
        awarenessTaskSchedule(task) ? 'life-awareness.review' : 'pulse.check',
        key,
        saved.kind,
        saved.conversationId,
        saved.messageId,
        +saved.deliveredAt,
        saved.observationFence,
      ]),
    )
    .digest('hex');
}
