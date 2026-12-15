import { z } from 'zod';

const kind = z.enum([
  'bill-due',
  'delivery-today',
  'commitment-due',
  'morning-calendar',
  'conflict-proposal',
  'change-digest',
  'morning-school-pickup',
  'morning-school-care',
  'weather-impact',
  'occasion-lead',
  'gift-ship-by',
  'morning-calendar-birthday',
  'thank-you',
  'rsvp-pending',
  'school-form-deadline',
]);
export type MorningStackActivityKind = z.infer<typeof kind>;

const count = z.number().int().nonnegative().max(100_000);
const ranked = z.strictObject({
  kind,
  produced: count.positive(),
  capacityHeld: count,
  scoreHeld: count,
  birthdayLimitHeld: count.positive().optional(),
  publicationHeld: count.positive().optional(),
});

export type RankedMorningCandidateCount = z.infer<typeof ranked>;

export function rankedMorningHeldCount(row: RankedMorningCandidateCount) {
  return (
    row.capacityHeld + row.scoreHeld + (row.birthdayLimitHeld ?? 0) + (row.publicationHeld ?? 0)
  );
}

const byKind = ranked.refine(
  (row) =>
    rankedMorningHeldCount(row) <= row.produced &&
    (row.kind === 'gift-ship-by' ||
      row.kind === 'occasion-lead' ||
      (row.birthdayLimitHeld === undefined && row.publicationHeld === undefined)),
);

const newsCandidate = z.strictObject({
  kind: z.literal('news-digest'),
  source: z.enum(['feed', 'query']),
  produced: z.literal(1),
  authorityHeld: z.union([z.literal(0), z.literal(1)]),
});
export type MorningNewsCandidateCount = z.infer<typeof newsCandidate>;

export const morningStackCandidateCounts = z
  .array(z.union([byKind, newsCandidate]))
  .max(kind.options.length + 1)
  .refine((rows) => new Set(rows.map((row) => row.kind)).size === rows.length);
export type MorningStackCandidateCounts = z.infer<typeof morningStackCandidateCounts>;

export const morningStackActivityEvidence = z.strictObject({
  version: z.literal(1),
  recordedAt: z.date(),
  counts: morningStackCandidateCounts,
});
