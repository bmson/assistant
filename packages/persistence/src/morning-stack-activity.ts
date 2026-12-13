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
const byKind = z
  .strictObject({ kind, produced: count.positive(), capacityHeld: count, scoreHeld: count })
  .refine(({ produced, capacityHeld, scoreHeld }) => capacityHeld + scoreHeld <= produced);

export const morningStackCandidateCounts = z
  .array(byKind)
  .max(kind.options.length)
  .refine((rows) => new Set(rows.map((row) => row.kind)).size === rows.length);
export type MorningStackCandidateCounts = z.infer<typeof morningStackCandidateCounts>;

export const morningStackActivityEvidence = z.strictObject({
  version: z.literal(1),
  recordedAt: z.date(),
  counts: morningStackCandidateCounts,
});
