import {
  type CalendarSubjectAttribution,
  type CalendarSubjectBasis,
  type CalendarUsualDriverPreference,
  combineCalendarSubjectAttributions,
} from './calendar-household-day.js';
import {
  type HouseholdCalendarSettings,
  isExtendedHouseholdCalendarPurpose,
} from './google-calendar-connection.js';
import type { ProfileContact } from './profile-people-read.js';

export type CalendarRosterContact = Pick<
  ProfileContact,
  'id' | 'name' | 'aliases' | 'emails' | 'relationship' | 'identityAuthority' | 'trust'
>;

const householdRoles = new Set([
  'child',
  'son',
  'daughter',
  'spouse',
  'wife',
  'husband',
  'partner',
  'parent',
  'mother',
  'father',
  'sibling',
  'sister',
  'brother',
  'grandparent',
  'grandmother',
  'grandfather',
  'relative',
  'caregiver',
]);
const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const maxAttributionTitleLength = 4096;
const maxAttributionTitleSeparators = 64;

export function canConfirmHouseholdRole(contact: CalendarRosterContact) {
  return (
    contact.identityAuthority === 'owner' &&
    contact.name.trim().length > 0 &&
    contact.name.length <= 120
  );
}

export function householdCalendarContacts(
  contacts: CalendarRosterContact[],
  roles?: HouseholdCalendarSettings['roles'],
) {
  return contacts.filter(
    (contact) =>
      canConfirmHouseholdRole(contact) &&
      (contact.trust === 'owner' ||
        householdRoles.has(normalized(contact.relationship)) ||
        roles?.some(({ contactId }) => contactId === contact.id)),
  );
}

/** Only an address belonging to exactly one People identity can match. */
export function householdAttendeeEmails(
  contact: CalendarRosterContact,
  contacts: CalendarRosterContact[],
) {
  return [...new Set((contact.emails ?? []).map(normalized))]
    .filter(
      (email) =>
        email.includes('@') &&
        contacts.filter((person) =>
          (person.emails ?? []).some((value) => normalized(value) === email),
        ).length === 1,
    )
    .sort();
}

export function calendarSourceSubject(input: {
  title: string;
  attendees: string[];
  contacts: CalendarRosterContact[];
  choice: HouseholdCalendarSettings['choices'][number];
  roles?: HouseholdCalendarSettings['roles'];
}): CalendarSubjectAttribution {
  const { contacts, choice } = input;
  // An unexamined title could contradict any proposed subject.
  if (input.title.length > maxAttributionTitleLength) return { state: 'unknown' };
  const household = new Map(
    householdCalendarContacts(contacts, input.roles).map((contact) => [contact.id, contact]),
  );
  function claim(ids: string[], basis: CalendarSubjectBasis): CalendarSubjectAttribution {
    const people = [...new Set(ids)].flatMap((id) => {
      const contact = household.get(id);
      return contact ? [{ id, label: contact.name }] : [];
    });
    return people.length > 0 && people.length <= 12 && ids.every((id) => household.has(id))
      ? { state: 'attributed', people, basis: [basis] }
      : { state: 'unknown' };
  }

  const contactsByName = new Map<string, Set<string>>();
  for (const { id, name, aliases } of contacts) {
    for (const label of [name, ...(aliases ?? [])]) {
      const key = normalized(label);
      if (!key) continue;
      const ids = contactsByName.get(key) ?? new Set<string>();
      ids.add(id);
      contactsByName.set(key, ids);
    }
  }
  const named = (name: string) => contactsByName.get(normalized(name));
  const titleClaims: CalendarSubjectAttribution[] = [];
  const title = input.title.trimEnd();
  let separators = 0;
  // A separator may be part of a reviewed name or alias. Check every
  // recognized prefix so a shorter match cannot hide a conflicting identity.
  for (const { 0: separator, index } of title.matchAll(/(?<!\s)\s+[–—-]\s+|:\s+/g)) {
    if (++separators > maxAttributionTitleSeparators) return { state: 'unknown' };
    if (!index || index + separator.length === title.length) continue;
    const prefix = title.slice(0, index);
    const exact = named(prefix);
    const names = exact ? [exact] : prefix.split(/\s+(?:and|&)\s+/iu).map(named);
    if (
      names.some(
        (matches) => matches && matches.size > 1 && [...matches].some((id) => household.has(id)),
      )
    ) {
      return { state: 'conflict' };
    }
    if (names.every((matches) => matches?.size === 1)) {
      titleClaims.push(
        claim(
          names.flatMap((matches) => (matches ? [...matches] : [])),
          'title_prefix',
        ),
      );
    }
  }

  const pins = choice.attendeeSubjectIdentities ?? [];
  const attendeeIds = new Set([
    ...(choice.attendeeSubjectContactIds ?? []).filter(
      (id) => !pins.some(({ contactId }) => id === contactId),
    ),
    ...pins.flatMap(({ contactId, emails }) => {
      const person = household.get(contactId);
      if (!person) return [];
      const current = householdAttendeeEmails(person, contacts);
      return emails.length === current.length && emails.every((email) => current.includes(email))
        ? [contactId]
        : [];
    }),
  ]);
  const attendees: string[] = [];
  for (const address of input.attendees) {
    const matches = contacts.filter(({ emails }) =>
      (emails ?? []).some((email) => normalized(email) === normalized(address)),
    );
    if (matches.length === 1 && matches[0] && attendeeIds.has(matches[0].id))
      attendees.push(matches[0].id);
  }
  return combineCalendarSubjectAttributions([
    ...titleClaims,
    claim(attendees, 'attendee'),
    claim(choice.subjectContactIds ?? [], 'calendar'),
  ]);
}

export function eligibleCalendarDriver(
  settings: HouseholdCalendarSettings,
  contacts: CalendarRosterContact[],
  choice: NonNullable<HouseholdCalendarSettings['choices'][number]['usualDriver']>,
) {
  const subjectRole = settings.roles?.find(({ contactId }) => contactId === choice.subjectId)?.role;
  const driverRole = settings.roles?.find(({ contactId }) => contactId === choice.driverId)?.role;
  if (!subjectRole || !driverRole || driverRole === 'child' || choice.driverId === choice.subjectId)
    return undefined;
  const subject = contacts.find(({ id }) => id === choice.subjectId);
  const driver = contacts.find(({ id }) => id === choice.driverId);
  if (subject && driver && canConfirmHouseholdRole(subject) && canConfirmHouseholdRole(driver))
    return driver;
}

export function resolveCalendarUsualDriver(input: {
  settings: HouseholdCalendarSettings;
  contacts: CalendarRosterContact[];
  choice: HouseholdCalendarSettings['choices'][number];
  subject: CalendarSubjectAttribution;
  connectionId: string;
}): CalendarUsualDriverPreference | undefined {
  const { choice, subject, settings } = input;
  if (choice.purpose !== 'household' && !isExtendedHouseholdCalendarPurpose(choice.purpose))
    return undefined;
  const preference = choice.usualDriver;
  if (
    !preference ||
    subject.state !== 'attributed' ||
    subject.people.length !== 1 ||
    subject.people[0]?.id !== preference.subjectId
  )
    return undefined;
  const driver = eligibleCalendarDriver(settings, input.contacts, preference);
  if (!driver) return undefined;
  return {
    ...preference,
    driverLabel: driver.name,
    calendarId: choice.id,
    connectionId: input.connectionId,
    settingsRevision: settings.revision,
  };
}
