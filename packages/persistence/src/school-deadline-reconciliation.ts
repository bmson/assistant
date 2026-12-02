import { z } from 'zod';
import { ownerLocalDay } from './nudge-policy.js';
import {
  currentSchoolDeadlineCandidates,
  type SchoolDeadlineEvidence,
} from './school-deadline-reminder.js';
import { schoolDeadlineSignalFromCandidate } from './signals.js';

const preciseInstant = z.iso.datetime({ precision: 9 });
const position = z
  .object({
    at: preciseInstant,
    id: z
      .string()
      .min(1)
      .max(1400)
      .regex(/^[\w-]+$/),
  })
  .strict();
const checkpoint = z
  .object({
    version: z.literal(1),
    ownerId: z.uuid(),
    generation: z.string().max(150).nullable(),
    through: preciseInstant,
    after: position.nullable(),
    complete: z.boolean(),
  })
  .strict();
export type SchoolDeadlineCheckpoint = z.infer<typeof checkpoint>;
export type SchoolDeadlinePosition = z.infer<typeof position>;

export function schoolDeadlineReconciliationKey(ownerId: string) {
  return `school-deadline-reconciliation-v1:${ownerId}`;
}

export function schoolDeadlinePageSize(size = 16) {
  if (!Number.isSafeInteger(size) || size < 1 || size > 32)
    throw new Error('School deadline reconciliation batch size must be between 1 and 32');
  return size;
}

export function schoolDeadlineCheckpoint(
  raw: unknown,
  ownerId: string,
  generation: string | null,
  now: Date,
): SchoolDeadlineCheckpoint {
  if (raw !== undefined) {
    if (typeof raw !== 'string' || raw.length > 1024)
      throw new Error('Invalid school deadline reconciliation checkpoint');
    const prior = checkpoint.parse(JSON.parse(raw));
    if (
      prior.ownerId !== ownerId ||
      (prior.after && prior.after.at > prior.through) ||
      (prior.complete && prior.after !== null) ||
      (!prior.complete && !prior.after)
    )
      throw new Error('Invalid school deadline reconciliation checkpoint scope');
    if (prior.generation === generation) return prior;
  }
  return {
    version: 1,
    ownerId,
    generation,
    through: now.toISOString().replace('Z', '000000Z'),
    after: null,
    complete: false,
  };
}

export function schoolDeadlineReconciliationSignals(
  evidence: SchoolDeadlineEvidence,
  ownerId: string,
  timeZone: string,
  now: Date,
  pageIds: ReadonlySet<string>,
) {
  const today = ownerLocalDay(timeZone, now);
  return (
    currentSchoolDeadlineCandidates(evidence, now, { includeSnoozed: true })
      // Without a thread identity there is no bounded way to check for a later revision.
      .filter(
        (source) => source.threadId && source.cutoff.iso >= today && pageIds.has(source.ingestId),
      )
      .map((source) => schoolDeadlineSignalFromCandidate(ownerId, source))
  );
}
