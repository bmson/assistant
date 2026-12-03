import {
  CONTACT_BIRTHDAY_SOURCE,
  type ContactBirthdayImport,
  type ContactBirthdayResult,
  contactBirthdayReadback,
  existingContactBirthday,
  type FamilyOccasionWriter,
  familyOccasionRevision,
  type ProfilePeopleReadRepository,
} from '@assistant/persistence';

export async function importSelectedContactBirthday(
  read: ProfilePeopleReadRepository,
  writer: FamilyOccasionWriter,
  input: ContactBirthdayImport,
): Promise<ContactBirthdayResult> {
  const { contactId, date, operationId } = input;
  const contact = await read.getContact(contactId);
  if (!contact || contact.trust === 'owner') return { outcome: 'not_found' };

  const birthdays = (await read.listOccasions(contactId)).filter(({ kind }) => kind === 'birthday');
  const existing = existingContactBirthday(birthdays, input);
  if (existing) return existing;
  if (!date) return { outcome: 'unconfirmed' };

  const saved = await writer.confirmFamilyOccasion({
    ...date,
    contactId,
    kind: 'birthday',
    label: '',
    leadDays: 7,
    notes: '',
    deceased: false,
    expected: familyOccasionRevision(birthdays, contact.identityRevision),
    selectedContactOperationId: operationId,
  });
  if (saved?.id === operationId && saved.source === CONTACT_BIRTHDAY_SOURCE)
    return contactBirthdayReadback('saved', saved);

  // The canonical writer refused a stale review. Inspect the current slot without replaying.
  const current = (await read.listOccasions(contactId)).filter(({ kind }) => kind === 'birthday');
  return existingContactBirthday(current, input) ?? { outcome: 'review_required' };
}
