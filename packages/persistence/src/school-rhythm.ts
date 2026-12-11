import { createHash } from 'node:crypto';
import { z } from 'zod';

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const zone = z
  .string()
  .max(100)
  .regex(/^[A-Za-z][A-Za-z0-9_+./-]*$/)
  .refine((value) => {
    try {
      return !!new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      return false;
    }
  });
const uuid = z.string().uuid();
export const schoolCalendarDate = z.iso.date();
export const schoolChildId = z.string().trim().min(1).max(512);
const sourceId = z.string().min(1).max(512);
export const schoolRhythmInput = z
  .object({
    schoolName: z.string().trim().min(1).max(120),
    calendarId: sourceId,
    placeId: uuid.nullable().default(null),
    timeZone: zone,
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    careStart: clock,
    dismissal: clock,
    careEnd: clock,
    adjustments: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ date: schoolCalendarDate, kind: z.literal('closed') }).strict(),
          z
            .object({
              date: schoolCalendarDate,
              kind: z.literal('early-dismissal'),
              dismissal: clock,
            })
            .strict(),
        ]),
      )
      .max(100),
  })
  .strict()
  .refine(
    ({ careStart, dismissal, careEnd, weekdays, adjustments }) =>
      careStart < dismissal &&
      dismissal <= careEnd &&
      new Set(weekdays).size === weekdays.length &&
      new Set(adjustments.map(({ date }) => date)).size === adjustments.length &&
      adjustments.every(
        (adjustment) =>
          adjustment.kind === 'closed' ||
          (careStart <= adjustment.dismissal && adjustment.dismissal < dismissal),
      ),
  );

export const schoolSourcePermission = z
  .object({
    provider: z.literal('google'),
    calendarId: sourceId,
    connectionId: uuid,
    selectionRevision: uuid,
    attributionRevision: uuid,
  })
  .strict();

export const schoolRhythmRecord = z
  .object({
    ownerId: uuid,
    childId: schoolChildId,
    revision: uuid,
    schoolId: uuid.nullable(),
    settings: schoolRhythmInput.nullable(),
    permission: schoolSourcePermission.nullable(),
  })
  .strict()
  .refine(({ settings, permission, schoolId }) =>
    settings && permission
      ? schoolId !== null && settings.calendarId === permission.calendarId
      : !settings && !permission && !schoolId,
  );

export type SchoolRhythmInput = z.infer<typeof schoolRhythmInput>;
export type SchoolSourcePermission = z.infer<typeof schoolSourcePermission>;
export type SchoolRhythmRecord = z.infer<typeof schoolRhythmRecord>;

export interface SchoolRhythmRepository {
  read(ownerId: string, childId: string): Promise<SchoolRhythmRecord | null>;
  change(expectedRevision: string | null, record: SchoolRhythmRecord): Promise<boolean>;
}

type SchoolDayScope = {
  schoolId: string;
  revision: string;
  permission: SchoolSourcePermission;
  date: string;
  timeZone: string;
};

export type SchoolCareDay =
  | { state: 'missing' | 'unverified'; revision: string | null }
  | (SchoolDayScope & { state: 'no-care'; day: null })
  | (SchoolDayScope & {
      state: 'configured';
      day: {
        kind: 'normal' | 'closed' | 'early-dismissal';
        careStart: string;
        careEnd: string;
        dismissal: string | null;
      };
    });

export function schoolRhythmKey(ownerId: string, childId: string) {
  return createHash('sha256')
    .update(JSON.stringify([ownerId, childId]))
    .digest('hex');
}
