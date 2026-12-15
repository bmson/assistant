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
const priorReceiptKinds = new Set<MorningStackActivityKind>([
  'delivery-today',
  'bill-due',
  'commitment-due',
  'school-form-deadline',
  'occasion-lead',
  'thank-you',
  'gift-ship-by',
  'change-digest',
  'conflict-proposal',
]);
const ranked = z.strictObject({
  kind,
  produced: count.positive(),
  capacityHeld: count,
  scoreHeld: count,
  birthdayLimitHeld: count.positive().optional(),
  publicationHeld: count.positive().optional(),
  priorReceiptHeld: count.positive().optional(),
});

export type RankedMorningCandidateCount = z.infer<typeof ranked>;

export function rankedMorningHeldCount(row: RankedMorningCandidateCount) {
  return (
    row.capacityHeld +
    row.scoreHeld +
    (row.birthdayLimitHeld ?? 0) +
    (row.publicationHeld ?? 0) +
    (row.priorReceiptHeld ?? 0)
  );
}

// A weather card can replace an ordinary Calendar row. Calendar-only birthdays
// are rechecked separately from the publication decision.
export function supportsMorningPublicationHold(kind: MorningStackActivityKind) {
  return kind !== 'morning-calendar' && kind !== 'morning-calendar-birthday';
}

const byKind = ranked.refine(
  (row) =>
    rankedMorningHeldCount(row) <= row.produced &&
    (row.birthdayLimitHeld === undefined ||
      row.kind === 'gift-ship-by' ||
      row.kind === 'occasion-lead') &&
    (row.priorReceiptHeld === undefined || priorReceiptKinds.has(row.kind)) &&
    (row.publicationHeld === undefined || supportsMorningPublicationHold(row.kind)),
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
