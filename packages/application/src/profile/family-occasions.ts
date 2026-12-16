import { detectOccasionInText } from '@assistant/core/memory/occasions';
import {
  belongsToFamilyOccasion,
  confirmedBirthday,
  FAMILY_OCCASION_SOURCE,
  type FamilyOccasionKind,
  type FamilyOccasionWriter,
  familyOccasionRevision,
  type ProfileContactSnapshot,
  type ProfileFact,
  type ProfileOccasion,
  type ProfilePeopleReadRepository,
  shippingLeadRevision,
  validBirthdayDate,
} from '@assistant/persistence';
import { z } from 'zod';
import { derivePersonGroup } from '../people-presentation.js';
import { normalizePersonOccasionInput } from './commands.js';

type MonthDay = { month: number; day: number };
type ClaimSource = 'People' | 'Memory' | 'Contacts' | 'Calendar';
export type OccasionCalendarEvent = {
  summary: string;
  start: string;
  calendar: string;
  status?: string | null;
};
type Person = Pick<ProfileContactSnapshot, 'id' | 'name' | 'relationship'>;
type Claim = MonthDay & { source: ClaimSource; detail?: string };
type UnlinkedClaim = Claim & { name: string; emails?: string[] };
const MAX_FAMILY = 40;
const MAX_FACTS = 250;
const fold = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

export async function loadFamilyOccasionRoster(read: ProfilePeopleReadRepository) {
  const [contacts, owner] = await Promise.all([read.listContacts(), read.getOwnerContact()]);
  const family = contacts.filter(
    (person) =>
      person.id !== owner?.id &&
      person.trust !== 'owner' &&
      person.trust !== 'unknown' &&
      derivePersonGroup(person) === 'family',
  );
  if (family.length > MAX_FAMILY) throw new Error('Family roster is too large to review safely');
  return { contacts, owner, family };
}

function validDate(month: number, day: number): MonthDay | undefined {
  const date = new Date(Date.UTC(2000, month - 1, day));
  if (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
    return { month, day };
  return undefined;
}

function compactDate(value: string): MonthDay | undefined {
  const match = /^(?:(\d{4})-?|--)(\d{2})-?(\d{2})(?:$|T)/u.exec(value);
  if (!match) return undefined;
  const [, year, rawMonth, rawDay] = match;
  const month = Number(rawMonth);
  const day = Number(rawDay);
  const monthDay = validDate(month, day);
  if (year === undefined || !monthDay) return monthDay;

  const fullYear = Number(year);
  const date = new Date(0);
  date.setUTCFullYear(fullYear, month - 1, day);
  return fullYear > 0 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? monthDay
    : undefined;
}

/** Only birthday/identity fields are read. The export is never stored. */
function contactClaims(vcard: string): UnlinkedClaim[] {
  const parse = (card: string, field: string) =>
    card.split('\n').flatMap((line) => {
      const separator = line.indexOf(':');
      if (separator < 0) return [];
      const property = line.slice(0, separator).split(';')[0]?.split('.').at(-1);
      const value = line.slice(separator + 1).trim();
      return property?.toUpperCase() === field && value ? [value] : [];
    });
  return [
    ...vcard
      .replace(/\r\n?/gu, '\n')
      .replace(/\n[ \t]/gu, '')
      .matchAll(/^BEGIN:VCARD\n([\s\S]*?)^END:VCARD\s*$/gimu),
  ].flatMap((entry) => {
    const card = entry[1] ?? '';
    const [name] = parse(card, 'FN');
    if (!name) return [];
    return parse(card, 'BDAY').flatMap((value) => {
      const date = compactDate(value);
      return date
        ? [{ ...date, name, emails: parse(card, 'EMAIL'), source: 'Contacts' as const }]
        : [];
    });
  });
}

function factClaim(
  fact: ProfileFact,
  person: ProfileContactSnapshot,
  kind: FamilyOccasionKind,
): Claim[] {
  if (fact.quarantined || fact.supersededById || (fact.validUntil && fact.validUntil <= new Date()))
    return [];
  const names = [person.name, ...(person.aliases ?? [])].map(fold);

  return fact.content.split(/(?<=[.!?])\s+|[\n;]+/u).flatMap((sentence) => {
    if (
      /[?"“”]|\b(?:not|never|maybe|might|guess|hypothetical|fictional|example|party|lunch|school)\b/iu.test(
        sentence,
      )
    )
      return [];
    const text = fold(sentence);
    const explicit =
      kind === 'birthday'
        ? names.some(
            (name) =>
              text.startsWith(`${name} was born `) ||
              text.startsWith(`${name}'s birthday `) ||
              text.startsWith(`${name}’s birthday `) ||
              text.startsWith(`${name}'s date of birth `) ||
              text.startsWith(`birthday for ${name}:`),
          )
        : /^(?:my|our|the owner's) (?:wedding )?anniversary (?:is|falls on) /u.test(text);
    if (!explicit) return [];
    const iso = /\b\d{4}-\d{2}-\d{2}\b/u.exec(sentence)?.[0];
    const detected = detectOccasionInText(sentence);
    const date = iso
      ? compactDate(iso)
      : detected?.kind === kind
        ? validDate(detected.month, detected.day)
        : undefined;
    return date ? [{ ...date, source: 'Memory' as const }] : [];
  });
}

function markedDeceased(facts: ProfileFact[], name: string) {
  return facts.some(
    (fact) =>
      !fact.quarantined &&
      fact.ownerConfirmed &&
      fact.content.split(/[.;\n]/u).some((sentence) => {
        const text = fold(sentence);
        return (
          text === fold(`${name} is deceased`) ||
          text === fold(`${name} has died`) ||
          text === fold(`${name} passed away`) ||
          text === 'deceased' ||
          text === "owner's notes: deceased"
        );
      }),
  );
}

export interface FamilyOccasionReviewRow {
  person: Person;
  kind: FamilyOccasionKind;
  expected: string;
  deceased: boolean;
  alreadyConfirmed: boolean;
  shipping?: { occasionId: string; leadDays: number | null; expected: string };
  saved: Array<MonthDay & { year: number | null; confirmed: boolean }>;
  candidates: Array<MonthDay & { sources: ClaimSource[]; details: string[] }>;
}
export interface FamilyOccasionReview {
  rows: FamilyOccasionReviewRow[];
  unresolved: Array<MonthDay & { name: string; source: ClaimSource; people: Person[] }>;
  factsIncomplete: boolean;
  hasOwner: boolean;
}

const personView = ({ id, name, relationship }: ProfileContactSnapshot): Person => ({
  id,
  name,
  relationship,
});

export async function reviewFamilyOccasions(
  read: ProfilePeopleReadRepository,
  events: readonly OccasionCalendarEvent[],
  vcard: string,
): Promise<FamilyOccasionReview> {
  const { family, owner, contacts } = await loadFamilyOccasionRoster(read);
  const birthdays = new Map<string, Claim[]>(family.map(({ id }) => [id, []]));
  const anniversaries: Claim[] = [];
  const unresolved: FamilyOccasionReview['unresolved'] = [];
  const unlinked = contactClaims(vcard);
  for (const event of events) {
    if (
      event.status === 'cancelled' ||
      /\b(?:school|academy|kindergarten|preschool)\b/iu.test(event.calendar) ||
      /\bschool\b/iu.test(event.summary)
    )
      continue;
    const date = compactDate(event.start);
    if (!date) continue;
    const summary = event.summary.trim();
    const birthday = /^(.{1,120})['’]s birthday$/iu.exec(summary);
    if (birthday?.[1]) unlinked.push({ ...date, name: birthday[1], source: 'Calendar' });
    if (/^(?:(?:our|wedding)\s+)?anniversary(?:\s+(?:lunch|dinner))?$/iu.test(summary))
      anniversaries.push({ ...date, source: 'Calendar', detail: summary });
  }
  for (const claim of unlinked) {
    const emailMatches = claim.emails?.length
      ? contacts.filter((person) =>
          person.emails?.some((email) =>
            claim.emails?.some((candidate) => fold(candidate) === fold(email)),
          ),
        )
      : [];
    const matches = emailMatches.length
      ? emailMatches
      : contacts.filter((person) =>
          [person.name, ...(person.aliases ?? [])].some((name) => fold(name) === fold(claim.name)),
        );
    const eligible = matches.filter(({ id }) => birthdays.has(id));
    if (matches.length === 1 && eligible[0]) birthdays.get(eligible[0].id)?.push(claim);
    else if (
      eligible.length > 0 &&
      !unresolved.some(
        (row) =>
          row.name === claim.name &&
          row.month === claim.month &&
          row.day === claim.day &&
          row.source === claim.source,
      )
    )
      unresolved.push({
        name: claim.name,
        month: claim.month,
        day: claim.day,
        source: claim.source,
        people: eligible.map(personView),
      });
  }

  const subjects = [
    ...family.map((person) => ({
      person,
      kind: 'birthday' as const,
      claims: birthdays.get(person.id) ?? [],
    })),
    ...(owner ? [{ person: owner, kind: 'anniversary' as const, claims: anniversaries }] : []),
  ];
  const rows: FamilyOccasionReviewRow[] = [];
  let factsIncomplete = false;
  for (const { person, kind, claims } of subjects) {
    const [{ rows: facts, total }, allOccasions] = await Promise.all([
      read.getFacts(person.id, MAX_FACTS),
      read.listOccasions(person.id),
    ]);
    if (total > facts.length) factsIncomplete = true;
    const existing = allOccasions.filter((row) => belongsToFamilyOccasion(row, kind));
    const active = existing.filter((row) => !row.quarantined);
    const choices = [
      ...active.flatMap((row): Claim[] =>
        validDate(row.month, row.day) ? [{ month: row.month, day: row.day, source: 'People' }] : [],
      ),
      ...facts.flatMap((fact) => factClaim(fact, person, kind)),
      ...claims,
    ];
    const candidates = new Map<string, FamilyOccasionReviewRow['candidates'][number]>();
    for (const { month, day, source, detail } of choices) {
      const key = `${month}/${day}`;
      const choice = candidates.get(key) ?? { month, day, sources: [], details: [] };
      if (!choice.sources.includes(source)) choice.sources.push(source);
      if (detail && !choice.details.includes(detail)) choice.details.push(detail);
      candidates.set(key, choice);
    }
    const birthday = confirmedBirthday(active);
    rows.push({
      ...(birthday && !markedDeceased(facts, person.name)
        ? {
            shipping: {
              occasionId: birthday.id,
              leadDays: birthday.shippingLeadDays ?? null,
              expected: shippingLeadRevision(birthday),
            },
          }
        : {}),
      person: personView(person),
      kind,
      expected: familyOccasionRevision(existing, person.identityRevision),
      alreadyConfirmed:
        active.length === 1 &&
        active[0]?.ownerConfirmed === true &&
        active[0]?.recurrence === 'annual',
      deceased:
        kind === 'birthday' &&
        (active.some((row) => row.deceased) || markedDeceased(facts, person.name)),
      saved: active.map(({ month, day, year, ownerConfirmed }) => ({
        month,
        day,
        year,
        confirmed: ownerConfirmed,
      })),
      candidates: [...candidates.values()],
    });
  }
  return { rows, unresolved, factsIncomplete, hasOwner: Boolean(owner) };
}

export async function confirmReviewedFamilyOccasion(
  read: ProfilePeopleReadRepository,
  writer: FamilyOccasionWriter,
  choice: {
    contactId: string;
    kind: FamilyOccasionKind;
    month: string;
    day: string;
    deceased: boolean;
    expected: string;
  },
): Promise<ProfileOccasion | null> {
  const { family, owner } = await loadFamilyOccasionRoster(read);
  const eligible =
    choice.kind === 'anniversary'
      ? owner?.id === choice.contactId && !choice.deceased
      : family.some(({ id }) => id === choice.contactId);
  if (!eligible) return null;
  const existing = (await read.listOccasions(choice.contactId)).filter((row) =>
    belongsToFamilyOccasion(row, choice.kind),
  );
  const matching = existing.find(
    (row) =>
      !row.quarantined && row.month === Number(choice.month) && row.day === Number(choice.day),
  );
  const now = new Date();
  const legacyBirthday =
    choice.kind === 'birthday' && matching && !validBirthdayDate(matching, now);
  const normalized = normalizePersonOccasionInput(
    {
      kind: choice.kind,
      month: choice.month,
      day: choice.day,
      year: legacyBirthday ? '' : (matching?.year?.toString() ?? ''),
      label: matching?.label ?? '',
      leadDays: matching?.leadDays.toString() ?? '',
      notes: matching?.notes ?? '',
    },
    now,
  );
  if ('error' in normalized) return null;
  const saved = await writer.confirmFamilyOccasion({
    ...normalized.value,
    year: legacyBirthday && matching.ownerConfirmed ? matching.year : normalized.value.year,
    contactId: choice.contactId,
    kind: choice.kind,
    deceased: choice.deceased,
    expected: choice.expected,
  });
  if (saved?.source !== FAMILY_OCCASION_SOURCE || !saved.ownerConfirmed || saved.quarantined)
    return null;
  return saved;
}

export const familyOccasionReviewInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('review'),
    includeCalendar: z.boolean().default(false),
    vcard: z.string().max(250_000).default(''),
  }),
  z.strictObject({
    action: z.literal('shipping-lead'),
    contactId: z.uuid(),
    occasionId: z.uuid(),
    expected: z.string().regex(/^[a-f0-9]{64}$/u),
    shippingLeadDays: z.number().int().min(1).max(60).nullable(),
  }),
  z.strictObject({
    action: z.literal('confirm'),
    contactId: z.uuid(),
    kind: z.enum(['birthday', 'anniversary']),
    month: z.string().regex(/^\d{1,2}$/u),
    day: z.string().regex(/^\d{1,2}$/u),
    deceased: z.boolean(),
    expected: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
]);
