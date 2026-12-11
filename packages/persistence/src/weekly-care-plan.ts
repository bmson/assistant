import { createHash } from 'node:crypto';
import { z } from 'zod';
import { householdCalendarConsent } from './household-calendar-consent.js';
import { schoolCalendarDate, schoolChildId, schoolRhythmRecord } from './school-rhythm.js';

const uuid = z.string().uuid();
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const localInterval = z
  .object({ start: clock, end: clock })
  .strict()
  .refine(({ start, end }) => start < end);
export const careWeekStart = schoolCalendarDate.refine(
  (value) => new Date(`${value}T12:00:00Z`).getUTCDay() === 1,
);
const day = z.discriminatedUnion('kind', [
  z.object({ date: schoolCalendarDate, kind: z.literal('exempt') }).strict(),
  z
    .object({
      date: schoolCalendarDate,
      kind: z.literal('confirmed'),
      camp: localInterval.nullable(),
      ownerCare: localInterval.nullable(),
      ownerOutOfOffice: localInterval.optional(),
      caregiver: z
        .object({ consentRevision: uuid, sourceId: uuid, hours: localInterval })
        .strict()
        .optional(),
      primaryDutyBlocksCare: z.literal(true).optional(),
    })
    .strict()
    .refine((day) => !day.primaryDutyBlocksCare || day.ownerCare !== null),
]);
export const weeklyCarePlanInput = z
  .array(day)
  .max(7)
  .refine((rows) => new Set(rows.map(({ date }) => date)).size === rows.length)
  .refine(
    (rows) =>
      new Set(
        rows.flatMap((row) =>
          row.kind === 'confirmed' && row.caregiver
            ? [JSON.stringify([row.caregiver.consentRevision, row.caregiver.sourceId])]
            : [],
        ),
      ).size <= 1,
  );
export const weeklyCarePlanFence = z
  .object({
    ownerId: uuid,
    childId: schoolChildId,
    weekStart: careWeekStart,
    schoolRevision: uuid,
    revision: uuid,
    expiresAt: z.iso.datetime(),
  })
  .strict();
export const weeklyCarePlanRecord = weeklyCarePlanFence
  .extend({
    days: weeklyCarePlanInput.nullable(),
  })
  .strict()
  .refine(({ weekStart, days }) => {
    const start = Date.parse(weekStart);
    return (
      !days ||
      days.every(
        ({ date }) => Date.parse(date) >= start && Date.parse(date) < start + 7 * 86_400_000,
      )
    );
  });
export type WeeklyCarePlanFence = z.infer<typeof weeklyCarePlanFence>;
export type SchoolCareAuthority = Pick<
  WeeklyCarePlanFence,
  'ownerId' | 'childId' | 'schoolRevision'
>;
export type WeeklyCarePlanRecord = z.infer<typeof weeklyCarePlanRecord>;
export type WeeklyCarePlanInput = z.infer<typeof weeklyCarePlanInput>;
export function plannedCaregiverSelection(days: WeeklyCarePlanInput | null) {
  const selected = days?.find((entry) => entry.kind === 'confirmed' && entry.caregiver);
  return selected?.kind === 'confirmed' ? selected.caregiver : undefined;
}
export function selectedCaregiverSourceCurrent(
  raw: unknown,
  selected: NonNullable<ReturnType<typeof plannedCaregiverSelection>>,
  now: Date,
) {
  const parsed = householdCalendarConsent.safeParse(raw);
  if (!parsed.success) return false;
  const { revision, recoveryEpoch, participant } = parsed.data;
  const source = participant?.confirmedCare;
  return Boolean(
    recoveryEpoch &&
      revision === selected.consentRevision &&
      source &&
      source.sourceId === selected.sourceId &&
      source.audienceEmail !== participant?.email &&
      Date.parse(source.selection.window.timeMax) > +now,
  );
}
export interface WeeklyCarePlanRepository {
  read(ownerId: string, childId: string, weekStart: string): Promise<WeeklyCarePlanRecord | null>;
  change(expected: string | null, record: WeeklyCarePlanRecord): Promise<boolean>;
}
export class WeeklyCarePlanChanged extends Error {
  constructor() {
    super('The weekly care plan changed');
  }
}
export const weeklyCarePlanKey = (ownerId: string, childId: string, weekStart: string) =>
  createHash('sha256')
    .update(JSON.stringify([ownerId, childId, weekStart]))
    .digest('hex');

export type SchoolRhythmFence = SchoolCareAuthority & {
  source?: { calendarId: string };
  schoolId?: string;
  timeZone?: string;
};

/** The selected school and confirmed role must still authorize the saved C6 record. */
export function weeklyCareSchoolPermissionCurrent(
  input: SchoolRhythmFence,
  schoolValue: unknown,
  base: import('./google-calendar-connection.js').GoogleCalendarConnectionState | null,
  household: import('./google-calendar-connection.js').GoogleCalendarConnectionState | null,
) {
  const school = schoolRhythmRecord.safeParse(schoolValue);
  if (!school.success) return false;
  const { permission, ownerId, childId, revision } = school.data;
  return Boolean(
    permission &&
      ownerId === input.ownerId &&
      childId === input.childId &&
      revision === input.schoolRevision &&
      (input.schoolId === undefined || input.schoolId === school.data.schoolId) &&
      (!input.source || input.source.calendarId === permission.calendarId) &&
      (input.timeZone === undefined || input.timeZone === school.data.settings?.timeZone) &&
      base?.ownerId === ownerId &&
      base.connection?.status === 'connected' &&
      base.connection.id === permission.connectionId &&
      base.household?.revision === permission.selectionRevision &&
      base.household.choices.some(
        ({ id, purpose }) => id === permission.calendarId && purpose === 'school',
      ) &&
      household?.household?.revision === permission.attributionRevision &&
      household.household.roles?.some(
        ({ contactId, role }) => contactId === childId && role === 'child',
      ),
  );
}
