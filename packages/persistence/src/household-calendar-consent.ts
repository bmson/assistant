import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

export const householdCalendarVisibility = z.enum(['busy', 'titles']);
export const householdCalendarUse = z.enum(['settings', 'agenda', 'briefing', 'coverage']);
export type HouseholdCalendarUse = z.infer<typeof householdCalendarUse>;

const sourceGrant = z.object({
  calendarId: z.string().min(1).max(512),
  label: z.string().min(1).max(250),
  visibility: householdCalendarVisibility,
  audienceEmail: z.email(),
});

const instant = z.iso.datetime({ offset: true });
export const confirmedCareWindow = z
  .object({ timeMin: instant, timeMax: instant })
  .strict()
  .refine(({ timeMin, timeMax }) => {
    const duration = Date.parse(timeMax) - Date.parse(timeMin);
    return duration > 0 && duration <= 8 * 86400_000;
  });
export const confirmedCareSelection = z
  .object({
    window: confirmedCareWindow,
    intervals: z.array(z.object({ start: instant, end: instant }).strict()).max(14),
  })
  .strict()
  .refine(({ window, intervals }) =>
    intervals.every(
      ({ start, end }, index) =>
        Date.parse(start) >= Date.parse(window.timeMin) &&
        Date.parse(end) <= Date.parse(window.timeMax) &&
        Date.parse(start) < Date.parse(end) &&
        (index === 0 || Date.parse(intervals[index - 1]?.end ?? '') <= Date.parse(start)),
    ),
  );

export const confirmedCareFence = z
  .object({
    ownerId: z.string().min(1),
    revision: z.uuid(),
    recoveryEpoch: z.uuid(),
    sourceId: z.uuid(),
    expiresAt: instant,
  })
  .strict();
export type ConfirmedCareFence = z.infer<typeof confirmedCareFence>;

export const householdCalendarConsent = z
  .object({
    revision: z.string().uuid(),
    recoveryEpoch: z.uuid().optional(),
    invitation: z.object({ id: z.string().uuid(), email: z.email() }).strict().nullable(),
    participant: z
      .object({
        generation: z.string().uuid(),
        subject: z.string().min(1),
        email: z.email(),
        sealedRefreshToken: z.string().min(1),
        grant: sourceGrant
          .extend({ audience: z.literal('owner_settings') })
          .strict()
          .nullable(),
        confirmedCare: z
          .object({
            audienceEmail: z.email(),
            sourceId: z.uuid(),
            selection: confirmedCareSelection,
          })
          .strict()
          .optional(),
        // Existing grants never imply permission for a new use.
        consumerGrants: z
          .object({
            agenda: sourceGrant.strict().nullable(),
            briefing: sourceGrant.strict().nullable(),
            coverage: sourceGrant
              .extend({ visibility: z.literal('busy') })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((state) => state.invitation !== null || state.participant === null);

export function erasedHouseholdCalendarConsent(recoveryEpoch?: string): HouseholdCalendarConsent {
  return {
    revision: randomUUID(),
    invitation: null,
    participant: null,
    ...(recoveryEpoch ? { recoveryEpoch } : {}),
  };
}

/** Transfer carries evidence of a reset, never active consent or a credential. */
export function portableHouseholdCalendarConsent(value: unknown): HouseholdCalendarConsent {
  const source = householdCalendarConsent.parse(value);
  const hex = createHash('sha256')
    .update(`household-calendar-transfer-v1:${source.revision}`)
    .digest('hex');
  const revision = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { revision, invitation: null, participant: null };
}

export type HouseholdCalendarConsent = z.infer<typeof householdCalendarConsent>;
/** Compare the previously authorized source inside the same transaction as its dependent write. */
export function confirmedCareIsCurrent(
  raw: unknown,
  ownerId: string,
  expected: ConfirmedCareFence,
  now: Date,
): boolean {
  const current = householdCalendarConsent.safeParse(raw);
  if (!current.success || expected.ownerId !== ownerId) return false;
  const { participant, recoveryEpoch, revision } = current.data;
  const source = participant?.confirmedCare;
  return (
    !!participant &&
    !!source &&
    source.audienceEmail !== participant.email &&
    source.sourceId === expected.sourceId &&
    source.selection.window.timeMax === expected.expiresAt &&
    Date.parse(expected.expiresAt) > +now &&
    recoveryEpoch === expected.recoveryEpoch &&
    revision === expected.revision
  );
}

export interface HouseholdCalendarConsentRepository {
  read(ownerId: string): Promise<HouseholdCalendarConsent | null>;
  replace(
    ownerId: string,
    expectedRevision: string | null,
    next: HouseholdCalendarConsent,
  ): Promise<boolean>;
}

export type HouseholdCalendarConsumerLink = (input: {
  agentId: string;
  use: Exclude<HouseholdCalendarUse, 'settings' | 'coverage'>;
  compareWork?: true;
  timeMin: string;
  timeMax: string;
}) => Promise<string | null>;
