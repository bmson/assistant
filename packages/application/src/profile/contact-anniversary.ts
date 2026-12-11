import {
  CONTACT_BIRTHDAY_SOURCE,
  type ContactBirthdayDate,
  type FamilyOccasionWriter,
  familyOccasionRevision,
  type ProfilePeopleReadRepository,
} from '@assistant/persistence';

type Anniversary = ContactBirthdayDate & { id: string; contactId: string };
export type ContactAnniversaryResult =
  | { outcome: 'saved' | 'already_saved'; anniversary: Anniversary }
  | { outcome: 'review_required' | 'not_found' | 'unconfirmed' };

export interface ContactAnniversaryImport {
  contactId: string;
  operationId: string;
  selection?: ContactBirthdayDate & { expectedContactRevision: string };
}

export function validContactAnniversary({ month, day, year }: ContactBirthdayDate): boolean {
  if (
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > 31 ||
    (year !== null &&
      (!Number.isInteger(year) || year < 1000 || year > new Date().getUTCFullYear()))
  )
    return false;
  const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export async function importSelectedContactAnniversary(
  reads: ProfilePeopleReadRepository,
  writer: FamilyOccasionWriter,
  { contactId, operationId, selection }: ContactAnniversaryImport,
): Promise<ContactAnniversaryResult> {
  const person = await reads.getContact(contactId);
  if (!person || person.trust === 'owner') return { outcome: 'not_found' };
  const matching = async () =>
    (await reads.listOccasions(contactId)).filter((row) => row.kind === 'anniversary');
  const rows = await matching();
  function interpret(
    row: (typeof rows)[number],
    outcome: 'saved' | 'already_saved',
  ): ContactAnniversaryResult {
    if (!row.ownerConfirmed || row.quarantined || row.recurrence !== 'annual' || row.deceased)
      return { outcome: 'review_required' };
    const { id, month, day, year } = row;
    return { outcome, anniversary: { id, contactId, month, day, year } };
  }
  const prior = rows.find(
    (row) => row.id === operationId && row.source === CONTACT_BIRTHDAY_SOURCE,
  );
  if (!selection) return prior ? interpret(prior, 'saved') : { outcome: 'unconfirmed' };
  const { month, day, year, expectedContactRevision } = selection;
  if (prior)
    return prior.month === month && prior.day === day && prior.year === year
      ? interpret(prior, 'saved')
      : { outcome: 'review_required' };
  if (person.identityRevision !== expectedContactRevision || !validContactAnniversary(selection))
    return { outcome: 'review_required' };
  const sameDay = rows.filter((row) => row.month === month && row.day === day);
  if (sameDay.length > 0) {
    const [existing] = sameDay;
    return sameDay.length === 1 && existing && (year === null || existing.year === year)
      ? interpret(existing, 'already_saved')
      : { outcome: 'review_required' };
  }
  const saved = await writer.confirmFamilyOccasion({
    contactId,
    kind: 'anniversary',
    month,
    day,
    year,
    label: 'Anniversary',
    notes: '',
    deceased: false,
    leadDays: 7,
    expected: familyOccasionRevision(rows, expectedContactRevision),
    selectedContactOperationId: operationId,
  });
  if (saved?.id === operationId && saved.source === CONTACT_BIRTHDAY_SOURCE)
    return interpret(saved, 'saved');
  const candidates = (await matching()).filter((row) => row.month === month && row.day === day);
  const [concurrent] = candidates;
  if (candidates.length !== 1 || !concurrent) return { outcome: 'review_required' };
  if (concurrent.id === operationId) {
    return concurrent.source === CONTACT_BIRTHDAY_SOURCE && concurrent.year === year
      ? interpret(concurrent, 'saved')
      : { outcome: 'review_required' };
  }
  return year === null || concurrent.year === year
    ? interpret(concurrent, 'already_saved')
    : { outcome: 'review_required' };
}
