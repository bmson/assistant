import { z } from 'zod';
import type { ContactPhoneImportReceipt } from './contact-phone-import.js';
import { emailIngestReadable } from './email-ingest-readiness.js';
import type { Records } from './records.js';
import type { SavedEncounterView } from './relationship-encounter.js';
import type { TextReceiptView } from './relationship-text-receipt.js';

export const CLOSENESS_TIERS = ['close', 'familiar', 'acquaintance'] as const;
export const CADENCE_PERSON_LIMIT = 500;
export const CADENCE_MAIL_LIMIT = 2_000;

const address = z.string().max(320).trim().toLowerCase().email();
export const relationshipCadencePreference = z
  .object({
    closenessTier: z.enum(CLOSENESS_TIERS),
    reconnectEveryDays: z.number().int().min(1).max(365),
    sender: address,
    mailbox: address,
  })
  .strict();

export type RelationshipCadencePreference = z.infer<typeof relationshipCadencePreference>;

export type CadenceContact = Pick<
  Records['contacts'],
  | 'id'
  | 'name'
  | 'emails'
  | 'trust'
  | 'identityAuthority'
  | 'relationshipCadence'
  | 'relationshipEncounter'
  | 'relationshipTextReceipt'
> & {
  phones?: string[];
  phoneImportReceipts?: ContactPhoneImportReceipt[] | null;
};

export const cadenceMailFields = [
  'id',
  'agentId',
  'mailbox',
  'fromEmail',
  'providerReceivedAt',
  'authenticated',
  'ingestMode',
  'admittedSourceId',
  'admittedSourceKind',
  'messagePersisted',
  'pipelineStage',
  'scoreStatus',
  'scoreOutcome',
  'classificationStatus',
  'preparedClassification',
  'category',
] as const;
export type CadenceMail = Pick<Records['emailIngest'], (typeof cadenceMailFields)[number]>;

export interface CadenceRead {
  asOf: string;
  timeZone: string;
  coverage: {
    email: 'outside_permission' | 'unavailable' | 'observed_only';
    calendar: 'outside_permission' | 'unavailable' | 'observed_only';
    message: 'outside_permission' | 'unavailable' | 'observed_only';
  };
  people: {
    personId: string;
    name: string;
    closenessTier: RelationshipCadencePreference['closenessTier'];
    reconnectEveryDays: number;
    evidence: 'outside_permission' | 'unavailable' | 'unknown' | 'observed';
    lastObservedContact: {
      sourceKind: 'email' | 'calendar' | 'message';
      sourceRef: string;
      occurredAt: string;
    } | null;
  }[];
}

export interface PersonCadenceSettings {
  mailbox: string | null;
  emails: string[];
  saved: RelationshipCadencePreference | null;
  encounter?: SavedEncounterView | null;
  textReceipt?: TextReceiptView | null;
}

export interface RelationshipCadenceRepository {
  /** Owner-scoped. Reads canonical settings and currently admitted evidence without writing. */
  read(asOf: Date): Promise<CadenceRead>;
  getPersonSettings(personId: string, now?: Date): Promise<PersonCadenceSettings | null>;
  /** Null opts out. Saving requires the mailbox the owner saw when confirming. */
  savePreference(
    personId: string,
    choice: RelationshipCadencePreference | null,
    expected: RelationshipCadencePreference | null,
  ): Promise<boolean>;
}

export function cadencePreference(row: CadenceContact): RelationshipCadencePreference | null {
  return relationshipCadencePreference.safeParse(row.relationshipCadence).data ?? null;
}

export function sameCadencePreference(
  current: RelationshipCadencePreference | null,
  expected: RelationshipCadencePreference | null,
): boolean {
  return (
    current?.closenessTier === expected?.closenessTier &&
    current?.reconnectEveryDays === expected?.reconnectEveryDays &&
    current?.sender === expected?.sender &&
    current?.mailbox === expected?.mailbox
  );
}

function cadenceSenderMatches(row: CadenceContact, sender: string): boolean {
  return row.emails.some((email) => email.trim().toLowerCase() === sender);
}

export function cadenceSenderIsConfirmed(
  row: CadenceContact,
  sender: string,
  contacts: readonly CadenceContact[],
): boolean {
  return (
    row.trust !== 'owner' &&
    row.identityAuthority === 'owner' &&
    cadenceSenderMatches(row, sender) &&
    contacts.filter((candidate) => cadenceSenderMatches(candidate, sender)).length === 1
  );
}

export function personCadenceSettings(
  personId: string,
  mailbox: string | null,
  contacts: readonly CadenceContact[],
): PersonCadenceSettings | null {
  const person = contacts.find((row) => row.id === personId && row.trust !== 'owner');
  if (!person) return null;
  const saved = cadencePreference(person);
  if (
    !saved &&
    !person.relationshipEncounter &&
    !person.relationshipTextReceipt &&
    person.identityAuthority !== 'owner'
  )
    return null;
  const emails = [
    ...new Set(
      person.emails.flatMap((email) => {
        const parsed = address.safeParse(email);
        return parsed.success && cadenceSenderIsConfirmed(person, parsed.data, contacts)
          ? [parsed.data]
          : [];
      }),
    ),
  ];
  return { mailbox, emails, saved };
}

export function cadenceAuthorizedSenders(
  contacts: readonly CadenceContact[],
  mailbox: string | null,
) {
  if (!mailbox) return new Map<string, string>();
  return new Map(
    contacts.flatMap((person) => {
      const preference = cadencePreference(person);
      return preference &&
        preference.mailbox === mailbox &&
        cadenceSenderIsConfirmed(person, preference.sender, contacts)
        ? [[preference.sender, person.id] as const]
        : [];
    }),
  );
}

export function readRelationshipCadence(input: {
  agentId: string;
  mailbox: string | null;
  timeZone: string;
  asOf: Date;
  contacts: readonly CadenceContact[];
  /** Null indicates an unavailable/incomplete read. No rows means a successful empty read. */
  mail: readonly CadenceMail[] | null;
  encounters?: {
    coverage: CadenceRead['coverage']['calendar'];
    unavailablePersonIds: ReadonlySet<string>;
    observations: ReadonlyMap<
      string,
      NonNullable<CadenceRead['people'][number]['lastObservedContact']>
    >;
  };
  texts?: {
    coverage: CadenceRead['coverage']['message'];
    unavailablePersonIds: ReadonlySet<string>;
    observations: ReadonlyMap<
      string,
      {
        sourceKind: 'message';
        sourceRef: string;
        occurredAt: string;
      }
    >;
  };
}): CadenceRead {
  const { contacts, mailbox, mail, agentId, asOf, timeZone } = input;
  const preferences = contacts.flatMap((person) => {
    const preference = cadencePreference(person);
    return preference && person.trust !== 'owner' ? [{ person, preference }] : [];
  });
  const enabled = cadenceAuthorizedSenders(contacts, mailbox);
  const latest = new Map<
    string,
    NonNullable<CadenceRead['people'][number]['lastObservedContact']>
  >();
  for (const row of mail ?? []) {
    const id = enabled.get(row.fromEmail);
    if (
      !id ||
      row.agentId !== agentId ||
      row.mailbox !== mailbox ||
      !row.id ||
      row.ingestMode !== 'direct' ||
      row.authenticated !== true ||
      row.admittedSourceKind !== 'message' ||
      !row.admittedSourceId ||
      row.messagePersisted !== true ||
      row.classificationStatus !== 'prepared' ||
      row.preparedClassification?.automated !== false ||
      /no-?reply|notifications?@|newsletter|mailer|donotreply/i.test(row.fromEmail) ||
      ['bulk', 'transactional', 'security'].includes(row.category) ||
      !emailIngestReadable(row) ||
      !(row.providerReceivedAt instanceof Date) ||
      !Number.isFinite(row.providerReceivedAt.getTime()) ||
      row.providerReceivedAt > asOf
    )
      continue;
    const occurredAt = row.providerReceivedAt.toISOString();
    const current = latest.get(id);
    if (
      !current ||
      occurredAt > current.occurredAt ||
      (occurredAt === current.occurredAt && row.id < current.sourceRef)
    )
      latest.set(id, { occurredAt, sourceKind: 'email', sourceRef: row.id });
  }
  const email = !enabled.size
    ? 'outside_permission'
    : mail === null
      ? 'unavailable'
      : 'observed_only';
  return {
    asOf: asOf.toISOString(),
    timeZone,
    coverage: {
      email,
      calendar: input.encounters?.coverage ?? 'outside_permission',
      message: input.texts?.coverage ?? 'outside_permission',
    },
    people: preferences.map(({ person, preference }) => {
      const emailObservation = latest.get(person.id);
      const encounter = input.encounters?.observations.get(person.id);
      const emailOrCalendar =
        encounter && (!emailObservation || encounter.occurredAt > emailObservation.occurredAt)
          ? encounter
          : (emailObservation ?? null);
      const text =
        input.texts?.coverage === 'observed_only'
          ? input.texts.observations.get(person.id)
          : undefined;
      // Existing mail/calendar precedence is preserved for equal timestamps.
      const lastObservedContact =
        text && (!emailOrCalendar || text.occurredAt > emailOrCalendar.occurredAt)
          ? text
          : emailOrCalendar;
      return {
        personId: person.id,
        name: person.name,
        closenessTier: preference.closenessTier,
        reconnectEveryDays: preference.reconnectEveryDays,
        evidence: lastObservedContact
          ? 'observed'
          : (enabled.get(preference.sender) === person.id && mail === null) ||
              input.encounters?.unavailablePersonIds.has(person.id) ||
              input.texts?.unavailablePersonIds.has(person.id)
            ? 'unavailable'
            : enabled.get(preference.sender) !== person.id
              ? 'outside_permission'
              : 'unknown',
        lastObservedContact,
      };
    }),
  };
}

function localDay(value: string, format: Intl.DateTimeFormat): number {
  const parts = format.formatToParts(new Date(value));
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day')) / 86_400_000;
}

/** Shared by the People preview and the future D10 weekly producer. */
export function selectWeeklyReconnects(read: CadenceRead) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: read.timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const today = localDay(read.asOf, format);
  return read.people
    .flatMap((person) => {
      if (person.evidence !== 'observed' || !person.lastObservedContact) return [];
      const elapsedDays = today - localDay(person.lastObservedContact.occurredAt, format);
      const overdueDays = elapsedDays - person.reconnectEveryDays;
      if (overdueDays < 0) return [];
      return [
        {
          personId: person.personId,
          name: person.name,
          elapsedDays,
          overdueDays,
          reconnectEveryDays: person.reconnectEveryDays,
        },
      ];
    })
    .sort((a, b) => b.overdueDays - a.overdueDays || a.personId.localeCompare(b.personId))
    .slice(0, 3);
}
