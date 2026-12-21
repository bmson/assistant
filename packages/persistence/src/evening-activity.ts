import { z } from 'zod';

const kind = z.enum([
  'evening-commitment',
  'evening-delivery',
  'evening-calendar',
  'evening-school-closure',
  'evening-calendar-conflict',
  'conference-heads-up',
  'evening-care',
  'school-form-deadline',
  'weather-impact',
]);
export type EveningCandidateKind = z.infer<typeof kind>;

const count = z.number().int().nonnegative().max(10_000);
const counts = z
  .array(
    z
      .strictObject({
        kind,
        produced: count.positive(),
        sectionLimitHeld: count,
        sourceChangedHeld: count,
      })
      .refine(
        ({ produced, sectionLimitHeld, sourceChangedHeld }) =>
          sectionLimitHeld + sourceChangedHeld <= produced,
      ),
  )
  .min(1)
  .max(kind.options.length)
  .refine((rows) => new Set(rows.map(({ kind }) => kind)).size === rows.length);

const civilDay = z.iso.date();
export const eveningActivityEvidence = z
  .strictObject({
    version: z.literal(1),
    recordedAt: z.date(),
    targetDay: civilDay,
    outcome: z.enum(['saved', 'held-only']),
    privacyGeneration: z.string().min(1).max(100).nullable(),
    /** Aggregate only. Legacy standalone selections witnessed no earlier source changes. */
    priorWeatherHolds: count.positive().optional(),
    counts,
  })
  .refine(
    ({ outcome, counts }) =>
      outcome === 'saved' || counts.some(({ sourceChangedHeld }) => sourceChangedHeld > 0),
  );
export type EveningActivityEvidence = z.infer<typeof eveningActivityEvidence>;
export type EveningActivityOutcome = Omit<EveningActivityEvidence, 'version' | 'recordedAt'>;
