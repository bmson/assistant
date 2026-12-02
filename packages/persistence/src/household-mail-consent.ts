import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const householdMailConsent = z
  .object({
    revision: z.uuid(),
    epoch: z.uuid(),
    invitation: z
      .object({ id: z.uuid(), email: z.email(), audience: z.email(), expires: z.number().int() })
      .strict()
      .nullable(),
    participant: z
      .object({
        subject: z.string().min(1),
        email: z.email(),
        generation: z.uuid(),
        credential: z.string().min(1).nullable(),
        grant: z
          .object({
            labelId: z.string().regex(/^Label_[A-Za-z0-9_-]{1,128}$/),
            category: z.literal('household-logistics'),
            use: z.literal('owner-settings'),
            field: z.literal('unread-count'),
            audience: z.email(),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(({ participant }) => !participant?.grant || !!participant.credential);

export type HouseholdMailConsent = z.infer<typeof householdMailConsent>;
export interface HouseholdMailConsentRepository {
  read(ownerId: string): Promise<HouseholdMailConsent | null>;
  replace(ownerId: string, expected: string | null, next: HouseholdMailConsent): Promise<boolean>;
}

export function emptyHouseholdMailConsent(epoch: string): HouseholdMailConsent {
  return { epoch, revision: randomUUID(), invitation: null, participant: null };
}

export function portableHouseholdMailConsent(): HouseholdMailConsent {
  return emptyHouseholdMailConsent(randomUUID());
}
