import { z } from 'zod';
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
