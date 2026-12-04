import type { Records } from './records.js';

export const CONTACT_BIRTHDAY_SOURCE = 'iphone_contacts';

export interface ContactBirthdayDate {
  month: number;
  day: number;
  year: number | null;
}

export interface ContactBirthdayImport {
  contactId: string;
  operationId: string;
  date?: ContactBirthdayDate;
}

type BirthdayRow = Pick<
  Records['occasions'],
  | 'id'
  | 'contactId'
  | 'month'
  | 'day'
  | 'year'
  | 'ownerConfirmed'
  | 'quarantined'
  | 'source'
  | 'recurrence'
>;

export type ContactBirthdayResult =
  | {
      outcome: 'saved' | 'already_saved';
      birthday: ContactBirthdayDate & { id: string; contactId: string };
    }
  | { outcome: 'review_required' | 'not_found' | 'unconfirmed' };

export function contactBirthdayReadback(
  outcome: 'saved' | 'already_saved',
  { id, contactId, month, day, year }: BirthdayRow,
): ContactBirthdayResult {
  return { outcome, birthday: { id, contactId, month, day, year } };
}

/** Undefined means the owner may add one new birthday. All other cases are read-only. */
export function existingContactBirthday(
  rows: BirthdayRow[],
  { date, operationId }: ContactBirthdayImport,
): ContactBirthdayResult | undefined {
  const [existing] = rows;
  if (!date) {
    return rows.length === 1 &&
      existing?.id === operationId &&
      existing.source === CONTACT_BIRTHDAY_SOURCE &&
      existing.ownerConfirmed === true &&
      existing.quarantined === false &&
      existing.recurrence === 'annual'
      ? contactBirthdayReadback('saved', existing)
      : { outcome: 'unconfirmed' };
  }
  if (!existing) return undefined;
  if (
    rows.length !== 1 ||
    existing.ownerConfirmed !== true ||
    existing.quarantined !== false ||
    existing.recurrence !== 'annual' ||
    existing.month !== date.month ||
    existing.day !== date.day ||
    (date.year !== null && existing.year !== date.year)
  )
    return { outcome: 'review_required' };
  if (existing.id === operationId && existing.source === CONTACT_BIRTHDAY_SOURCE) {
    return existing.year === date.year
      ? contactBirthdayReadback('saved', existing)
      : { outcome: 'review_required' };
  }
  return contactBirthdayReadback('already_saved', existing);
}
