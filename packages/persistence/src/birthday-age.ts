export const BIRTHDAY_DATE_ERROR =
  'Enter a real birth date for someone aged 0–110, or leave the year blank.';

export interface BirthdayDate {
  month: number;
  day: number;
  year?: number | null;
}

/** A birthday without a year can include February 29. */
export function validBirthdayDate({ month, day, year }: BirthdayDate, now: Date): boolean {
  if (!Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year != null && (!Number.isInteger(year) || year < 1000 || year > 9999)) return false;
  const birth = new Date(Date.UTC(year ?? 2000, month - 1, day));
  if (birth.getUTCMonth() !== month - 1 || birth.getUTCDate() !== day) return false;
  if (year == null) return true;
  const thisYear = now.getUTCFullYear();
  const today = Date.UTC(thisYear, now.getUTCMonth(), now.getUTCDate());
  // Match the annual occurrence convention, which rolls February 29 to March 1
  // in a non-leap year.
  const anniversary = Date.UTC(thisYear, month - 1, day);
  const completedAge = thisYear - year - Number(today < anniversary);
  return birth.getTime() <= today && completedAge >= 0 && completedAge <= 110;
}

export function assertValidOccasionBirthday(
  occasion: BirthdayDate & { kind: string },
  now: Date,
): void {
  if (occasion.kind === 'birthday' && !validBirthdayDate(occasion, now))
    throw new Error(BIRTHDAY_DATE_ERROR);
}

/** Review can carry forward a previously confirmed date, including legacy values. */
export function canConfirmOccasionBirthday(
  choice: BirthdayDate & { kind: string },
  existing: (BirthdayDate & { ownerConfirmed: boolean; quarantined: boolean }) | undefined,
  now: Date,
): boolean {
  return (
    choice.kind !== 'birthday' ||
    validBirthdayDate(choice, now) ||
    Boolean(
      existing?.ownerConfirmed &&
        !existing.quarantined &&
        existing.month === choice.month &&
        existing.day === choice.day &&
        existing.year === choice.year,
    )
  );
}
