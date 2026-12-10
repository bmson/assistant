import { createHash } from 'node:crypto';
import { z } from 'zod';
import { calendarOccurrenceKey } from './calendar-occurrence.js';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
} from './google-calendar-connection.js';
import {
  type CadenceContact,
  cadencePreference,
  cadenceSenderIsConfirmed,
} from './relationship-cadence.js';

/** A server-resolved occurrence from a current, previously authorized detail source. */
export interface AuthorizedEncounterEvent {
  /** Opaque binding to the installation, provider account and current source authority. */
  authority: string;
  calendarId: string;
  eventId: string;
  recurringEventId?: string;
  originalStartTime?: string;
  start: string;
  end: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  attendeeEmails: readonly string[];
}

const instant = z.iso.datetime();
export const relationshipEncounter = z.strictObject({
  personId: z.uuid(),
  calendarId: z.string().min(1).max(1024),
  eventId: z.string().min(1).max(1024),
  occurrenceKey: z.string().regex(/^[a-f0-9]{64}$/u),
  authority: z.string().min(1).max(256),
  attendeeEmail: z.email().max(320),
  occurredAt: instant,
  confirmedAt: instant,
  withdrawnAt: instant.nullable(),
});
export type RelationshipEncounter = z.infer<typeof relationshipEncounter>;

export type EncounterReview = Pick<
  RelationshipEncounter,
  | 'personId'
  | 'calendarId'
  | 'eventId'
  | 'occurrenceKey'
  | 'authority'
  | 'attendeeEmail'
  | 'occurredAt'
>;

const providerInstant = z.iso.datetime({ offset: true });

/** Produces the dated review target. An authorized event alone is never a contact observation. */
export function reviewRelationshipEncounter(
  event: AuthorizedEncounterEvent,
  personId: string,
  people: readonly CadenceContact[],
  asOf: Date,
): EncounterReview | null {
  const person = people.find((row) => row.id === personId);
  if (
    !person ||
    !z.uuid().safeParse(personId).success ||
    event.status !== 'confirmed' ||
    !event.calendarId ||
    event.calendarId.length > 1024 ||
    !event.eventId ||
    event.eventId.length > 1024 ||
    !event.authority ||
    event.authority.length > 256 ||
    !Number.isFinite(+asOf) ||
    !providerInstant.safeParse(event.start).success ||
    !providerInstant.safeParse(event.end).success ||
    (event.originalStartTime !== undefined &&
      !providerInstant.safeParse(event.originalStartTime).success)
  )
    return null;

  const start = Date.parse(event.start);
  const end = Date.parse(event.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end > +asOf) return null;
  const attendees = new Set(event.attendeeEmails.map((email) => email.trim().toLowerCase()));
  const attendeeEmail = person.emails
    .map((email) => email.trim().toLowerCase())
    .sort()
    .find(
      (email) =>
        attendees.has(email) &&
        z.email().safeParse(email).success &&
        cadenceSenderIsConfirmed(person, email, people),
    );
  if (!attendeeEmail) return null;

  const occurrence = calendarOccurrenceKey(event);
  if (!occurrence || occurrence.length > 8192) return null;
  // The canonical provider key uses NUL separators. Persist its digest in both stores.
  const occurrenceKey = createHash('sha256').update(occurrence).digest('hex');
  return {
    personId,
    calendarId: event.calendarId,
    eventId: event.eventId,
    occurrenceKey,
    authority: event.authority,
    attendeeEmail,
    occurredAt: new Date(start).toISOString(),
  };
}

function sameReview(left: EncounterReview, right: EncounterReview): boolean {
  return (
    left.personId === right.personId &&
    left.calendarId === right.calendarId &&
    left.eventId === right.eventId &&
    left.occurrenceKey === right.occurrenceKey &&
    left.authority === right.authority &&
    left.attendeeEmail === right.attendeeEmail &&
    left.occurredAt === right.occurredAt
  );
}

/** Call only on an explicit owner confirmation with a freshly resolved review target. */
export function confirmRelationshipEncounter(
  shown: EncounterReview,
  current: EncounterReview | null,
  asOf: Date,
): RelationshipEncounter | null {
  if (!current || !sameReview(shown, current)) return null;
  return relationshipEncounter.parse({
    ...current,
    confirmedAt: asOf.toISOString(),
    withdrawnAt: null,
  });
}

/** Withdrawal can be applied with no Calendar connection. */
export function withdrawRelationshipEncounter(
  saved: RelationshipEncounter,
  asOf: Date,
): RelationshipEncounter {
  return saved.withdrawnAt === null ? { ...saved, withdrawnAt: asOf.toISOString() } : saved;
}

/** A live source can validate a saved encounter. It cannot create or revive one. */
export function observedRelationshipEncounter(
  saved: RelationshipEncounter,
  current: EncounterReview | null,
  asOf: Date,
) {
  if (
    saved.withdrawnAt ||
    !current ||
    !sameReview(saved, current) ||
    Date.parse(saved.confirmedAt) > +asOf
  )
    return null;
  return {
    sourceKind: 'calendar' as const,
    sourceRef: createHash('sha256')
      .update(
        JSON.stringify([
          'confirmed-encounter',
          saved.personId,
          saved.authority,
          saved.occurrenceKey,
          saved.confirmedAt,
        ]),
      )
      .digest('hex'),
    occurredAt: saved.occurredAt,
  };
}

export function selectedEncounterCalendarSource(
  state: GoogleCalendarConnectionState | null,
  ownerId: string,
  calendarId: string,
) {
  const connection = state?.connection;
  const settings = state?.household;
  if (
    state?.ownerId !== ownerId ||
    connection?.status !== 'connected' ||
    !connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) ||
    !settings?.choices.some(({ id, purpose }) => id === calendarId && purpose === 'household')
  )
    return null;
  return {
    connectionId: connection.id,
    email: connection.account.email,
    authority: createHash('sha256')
      .update(
        JSON.stringify([
          'relationship-encounter',
          ownerId,
          connection.id,
          connection.account.subject,
          connection.account.email,
          settings.revision,
          calendarId,
        ]),
      )
      .digest('hex'),
  };
}

export interface EncounterRepository {
  previewEncounter(event: AuthorizedEncounterEvent, now: Date): Promise<EncounterOption[]>;
  confirmEncounter(
    event: AuthorizedEncounterEvent,
    personId: string,
    review: string,
    now: Date,
  ): Promise<boolean>;
  withdrawEncounter(personId: string, revision: string, now: Date): Promise<boolean>;
}

export type EncounterOption = {
  personId: string;
  name: string;
  email: string;
  occurredAt: string;
  review: string;
  replaces: boolean;
};
export type SavedEncounterView = {
  occurredAt: string;
  revision: string;
  state: 'confirmed' | 'unavailable' | 'withdrawn';
};

export function encounterRevision(saved: RelationshipEncounter | null) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        saved
          ? [
              saved.personId,
              saved.calendarId,
              saved.eventId,
              saved.occurrenceKey,
              saved.authority,
              saved.attendeeEmail,
              saved.occurredAt,
              saved.confirmedAt,
              saved.withdrawnAt,
            ]
          : null,
      ),
    )
    .digest('hex');
}

export function savedEncounter(person: CadenceContact) {
  const parsed = relationshipEncounter.safeParse(person.relationshipEncounter);
  return parsed.success && parsed.data.personId === person.id ? parsed.data : null;
}

function reviewToken(review: EncounterReview, saved: RelationshipEncounter | null) {
  return createHash('sha256')
    .update(JSON.stringify([review, encounterRevision(saved)]))
    .digest('hex');
}

export function encounterOptions(
  event: AuthorizedEncounterEvent,
  people: readonly CadenceContact[],
  now: Date,
): EncounterOption[] {
  return people.flatMap((person) => {
    const target = reviewRelationshipEncounter(event, person.id, people, now);
    if (!target) return [];
    const saved = savedEncounter(person);
    return [
      {
        personId: person.id,
        name: person.name,
        email: target.attendeeEmail,
        occurredAt: target.occurredAt,
        review: reviewToken(target, saved),
        replaces: Boolean(saved && !saved.withdrawnAt),
      },
    ];
  });
}

export function confirmEncounterOption(
  event: AuthorizedEncounterEvent,
  person: CadenceContact,
  people: readonly CadenceContact[],
  review: string,
  state: GoogleCalendarConnectionState | null,
  ownerId: string,
  now: Date,
) {
  const source = selectedEncounterCalendarSource(state, ownerId, event.calendarId);
  const target = reviewRelationshipEncounter(event, person.id, people, now);
  if (
    !target ||
    source?.authority !== target.authority ||
    reviewToken(target, savedEncounter(person)) !== review
  )
    return null;
  return confirmRelationshipEncounter(target, target, now);
}

function authorizedSavedEncounter(
  saved: RelationshipEncounter,
  person: CadenceContact,
  people: readonly CadenceContact[],
  state: GoogleCalendarConnectionState | null,
  ownerId: string,
  now: Date,
) {
  const authority = selectedEncounterCalendarSource(state, ownerId, saved.calendarId)?.authority;
  return authority === saved.authority &&
    cadenceSenderIsConfirmed(person, saved.attendeeEmail, people)
    ? observedRelationshipEncounter(saved, saved, now)
    : null;
}

/** The date is an owner attestation. Current stored Calendar authority controls use. */
export function encounterView(
  person: CadenceContact,
  people: readonly CadenceContact[],
  state: GoogleCalendarConnectionState | null,
  ownerId: string,
  now: Date,
): SavedEncounterView | null {
  const saved = savedEncounter(person);
  if (!saved) return null;
  return {
    occurredAt: saved.occurredAt,
    revision: encounterRevision(saved),
    state: saved.withdrawnAt
      ? 'withdrawn'
      : authorizedSavedEncounter(saved, person, people, state, ownerId, now)
        ? 'confirmed'
        : 'unavailable',
  };
}

export function cadenceEncounters(
  people: readonly CadenceContact[],
  state: GoogleCalendarConnectionState | null,
  ownerId: string,
  now: Date,
) {
  const observations = new Map<
    string,
    NonNullable<ReturnType<typeof observedRelationshipEncounter>>
  >();
  const unavailablePersonIds = new Set<string>();
  for (const person of people) {
    if (!cadencePreference(person)) continue;
    const saved = savedEncounter(person);
    if (!saved || saved.withdrawnAt) continue;
    const observed = authorizedSavedEncounter(saved, person, people, state, ownerId, now);
    if (observed) observations.set(person.id, observed);
    else unavailablePersonIds.add(person.id);
  }
  const coverage = unavailablePersonIds.size
    ? 'unavailable'
    : observations.size
      ? 'observed_only'
      : 'outside_permission';
  return { observations, coverage, unavailablePersonIds } as const;
}
