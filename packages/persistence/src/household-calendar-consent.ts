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
