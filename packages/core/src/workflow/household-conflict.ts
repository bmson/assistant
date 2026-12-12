import { createHash } from 'node:crypto';
import { sameCalendarOccurrence } from '@assistant/persistence';
import { parseCalendarSubjectAttribution } from '@assistant/persistence/calendar-household-day';
import { z } from 'zod';
import {
  calendarRelationship,
  isCalendarAdvisoryRelationship,
  possibleCalendarIdentityDisagreement,
} from './calendar-relationship.js';

const instantSchema = z.string().datetime({ offset: true });
const intervalSchema = z.object({ start: instantSchema, end: instantSchema });
const eventSchema = z
  .object({
    start: z.string(),
    end: z.string(),
    calendar: z.string(),
    calendarId: z.string().min(1),
    eventId: z.string().min(1),
    summary: z.string().min(1),
    location: z.string().optional(),
    status: z.string().optional(),
    allDay: z.boolean(),
    blocksTime: z.boolean().optional(),
    iCalUID: z.string().optional(),
    recurringEventId: z.string().optional(),
    originalStartTime: z.string().optional(),
    subjectAttribution: z.unknown(),
  })
  .passthrough();
const agendaSchema = z.object({
  householdCalendarSelection: z.literal(true),
  complete: z.literal(true),
  householdBusyComplete: z.literal(true).optional(),
  events: z.array(eventSchema),
});

const routeSchema = z.object({
  origin: z.object({
    label: z.string(),
    address: z.string().optional(),
    current: z.literal(false),
  }),
  destination: z.object({ label: z.string(), address: z.string().optional() }),
  mode: z.literal('driving'),
  arriveAt: instantSchema,
  departAt: instantSchema,
  durationSeconds: z.number().positive(),
});

/** The same complete selected-agenda evidence is required for briefing and review. */
export function householdAgendaEvents(agenda: unknown) {
  const parsed = agendaSchema.safeParse(agenda);
  return parsed.success ? parsed.data.events : null;
}

type Interval = z.infer<typeof intervalSchema>;
type Event = z.infer<typeof eventSchema>;
type CommittedAppointment = {
  calendarId: string;
  eventId: string;
  subjectId: string;
  destination: string;
};
type Adult = {
  id: string;
  name: string;
  origin: string;
  availability: { complete: boolean; busy: Interval[] };
};
type RouteQuery = { origin: string; destination: string; arriveBy: string; mode: 'driving' };
type ConflictInput = {
  agenda: unknown;
  owner: Adult & { keeps: CommittedAppointment; currentlyCovers: CommittedAppointment };
  driver: Adult & { phone: string };
  window: Interval;
  timeZone: string;
  authorityRevision?: string;
  now: Date;
  directions(query: RouteQuery): Promise<unknown>;
};
type Leg = {
  event: Event;
  departure: string;
  minutes: number;
  freeStart: number;
  freeEnd: number;
};
type Unavailable = { kind: 'unavailable'; reason: string };

function unavailable(reason: string): Unavailable {
  return { kind: 'unavailable', reason };
}

function interval(value: Interval) {
  const checked = intervalSchema.safeParse(value);
  if (!checked.success) return null;
  const start = Date.parse(checked.data.start);
  const end = Date.parse(checked.data.end);
  return start < end ? { start, end } : null;
}

function matchAppointment(events: Event[], ref: CommittedAppointment) {
  const matches = events.filter(
    (event) => event.calendarId === ref.calendarId && event.eventId === ref.eventId,
  );
  if (matches.length !== 1) return null;
  const event = matches[0];
  if (!event || event.allDay || event.status === 'cancelled' || !interval(event)) return null;
  const subject = parseCalendarSubjectAttribution(event.subjectAttribution);
  return subject?.state === 'attributed' &&
    subject.people.length === 1 &&
    subject.people[0]?.id === ref.subjectId
    ? { event, subject: subject.people[0].label }
    : null;
}

function availability(adult: Adult) {
  if (!adult.availability.complete) return null;
  const slots = adult.availability.busy.map(interval);
  return slots.some((slot) => slot === null) ? null : slots.flatMap((slot) => slot ?? []);
}

async function checkLeg(
  input: ConflictInput,
  adult: Adult,
  event: Event,
  confirmedDestination: string,
  otherCommitments: Event[] = [],
): Promise<Leg | Unavailable> {
  const coverage = interval(input.window);
  const appointment = interval(event);
  const slots = availability(adult);
  if (!coverage || !appointment || !slots)
    return unavailable(`Calendar availability could not be verified for ${adult.name}.`);

  const destination = event.location?.trim();
  if (!adult.origin.trim() || !destination || destination !== confirmedDestination)
    return unavailable(`A travel location needs confirmation for ${adult.name}.`);

  const result = await input
    .directions({
      origin: adult.origin,
      destination,
      arriveBy: event.start,
      mode: 'driving',
    })
    .catch(() => null);
  const parsed = routeSchema.safeParse(result);
  if (!parsed.success) return unavailable(`Travel time could not be verified for ${adult.name}.`);
  const route = parsed.data;
  const departure = Date.parse(route.departAt);
  if (
    (route.origin.label !== adult.origin && route.origin.address !== adult.origin) ||
    (route.destination.label !== destination && route.destination.address !== destination) ||
    Date.parse(route.arriveAt) !== appointment.start ||
    appointment.start - departure !== route.durationSeconds * 1000
  )
    return unavailable(`Travel time could not be verified for ${adult.name}.`);

  if (departure < Math.max(coverage.start, +input.now) || appointment.end > coverage.end)
    return unavailable(`The trip and appointment do not fit ${adult.name}’s checked window.`);

  for (const commitment of otherCommitments) {
    const slot = interval(commitment);
    if (!slot) return unavailable('Another household appointment needs its time verified.');
    slots.push(slot);
  }
  if (slots.some((slot) => slot.start < appointment.end && slot.end > departure))
    return unavailable(`${adult.name} has a calendar conflict during the trip or appointment.`);

  return {
    event,
    departure: route.departAt,
    minutes: Math.ceil(route.durationSeconds / 60),
    freeStart: slots.reduce(
      (start, slot) => (slot.end <= departure ? Math.max(start, slot.end) : start),
      coverage.start,
    ),
    freeEnd: slots.reduce(
      (end, slot) => (slot.start >= appointment.end ? Math.min(end, slot.start) : end),
      coverage.end,
    ),
  };
}

/** Evaluate a single owner-confirmed split. The caller supplies consented,
 * separately scoped availability and confirmed origin and assignment bindings. */
export async function evaluateHouseholdConflict(input: ConflictInput) {
  const events = householdAgendaEvents(input.agenda);
  if (!events || !Number.isFinite(+input.now))
    return unavailable('The household schedule could not be verified.');
  const keep = matchAppointment(events, input.owner.keeps);
  const handoff = matchAppointment(events, input.owner.currentlyCovers);
  if (
    !keep ||
    !handoff ||
    input.owner.keeps.subjectId === input.owner.currentlyCovers.subjectId ||
    input.owner.id === input.driver.id ||
    !/^\+\d{7,15}$/.test(input.driver.phone)
  )
    return unavailable('The people and appointments need confirmation.');

  const pair = [keep.event, handoff.event] as const;
  const overlaps =
    Date.parse(keep.event.start) < Date.parse(handoff.event.end) &&
    Date.parse(handoff.event.start) < Date.parse(keep.event.end);
  const possibleCopy =
    sameCalendarOccurrence(...pair) ||
    isCalendarAdvisoryRelationship(calendarRelationship(...pair)) ||
    possibleCalendarIdentityDisagreement(...pair);
  if (!overlaps || possibleCopy)
    return unavailable('Two distinct overlapping appointments could not be verified.');

  const conflictingCopy = events.some((event) =>
    pair.some(
      (appointment) =>
        event !== appointment &&
        sameCalendarOccurrence(event, appointment) &&
        (event.start !== appointment.start ||
          event.end !== appointment.end ||
          event.status !== appointment.status ||
          event.location !== appointment.location ||
          JSON.stringify(event.subjectAttribution) !==
            JSON.stringify(appointment.subjectAttribution)),
    ),
  );
  if (conflictingCopy)
    return unavailable('Calendar copies disagree about one of the appointments.');

  const otherCommitments = events.filter(
    (event) =>
      event.blocksTime !== false &&
      event.status !== 'cancelled' &&
      !pair.some(
        (appointment) => event === appointment || sameCalendarOccurrence(event, appointment),
      ),
  );
  const [ownerLeg, driverLeg] = await Promise.all([
    checkLeg(input, input.owner, keep.event, input.owner.keeps.destination, otherCommitments),
    checkLeg(input, input.driver, handoff.event, input.owner.currentlyCovers.destination),
  ]);
  if ('reason' in ownerLeg) return ownerLeg;
  if ('reason' in driverLeg) return driverLeg;

  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: input.timeZone,
    hour: 'numeric',
    minute: '2-digit',
  });
  const free = (leg: Leg) => format.formatRange(new Date(leg.freeStart), new Date(leg.freeEnd));
  const summary = `${input.driver.name}’s calendar is free ${free(driverLeg)}. Could they cover ${handoff.event.summary} for ${handoff.subject}?`;
  const draft = {
    to: input.driver.phone,
    body: `Hi ${input.driver.name}, can you take ${handoff.subject} to ${handoff.event.summary} at ${format.format(new Date(handoff.event.start))}?`,
  };
  const revision = createHash('sha256')
    .update(
      JSON.stringify({
        authority: input.authorityRevision,
        owner: input.owner.id,
        driver: input.driver.id,
        origins: [input.owner.origin, input.driver.origin],
        appointments: [ownerLeg, driverLeg].map(
          ({ event, departure, minutes, freeStart, freeEnd }) => [
            event.calendarId,
            event.eventId,
            event.summary,
            event.location,
            event.start,
            event.end,
            departure,
            minutes,
            freeStart,
            freeEnd,
          ],
        ),
        draft,
      }),
    )
    .digest('hex');
  return {
    kind: 'proposal' as const,
    revision,
    summary,
    actionLabel: `Review text to ${input.driver.name}`,
    draft,
    details: [
      {
        label: 'You',
        value: `${keep.event.summary} · ${ownerLeg.minutes} min drive · leave ${format.format(new Date(ownerLeg.departure))}`,
      },
      {
        label: input.driver.name,
        value: `${handoff.event.summary} · ${driverLeg.minutes} min drive · leave ${format.format(new Date(driverLeg.departure))}`,
      },
      {
        label: 'Availability',
        value: `You can cover your trip and visit within ${free(ownerLeg)} if ${input.driver.name} confirms.`,
      },
    ],
  };
}

export type ConflictProposal = Extract<
  Awaited<ReturnType<typeof evaluateHouseholdConflict>>,
  { kind: 'proposal' }
>;
type DraftReview = ConflictProposal['draft'] & { revision: string };

/** The decision caller owns authorization and one-time submission. Recheck
 * the evidence before releasing the reviewed text to message preparation. */
export async function revalidateHouseholdDraft(
  proposal: ConflictProposal,
  review: DraftReview,
  readFresh: () => ReturnType<typeof evaluateHouseholdConflict>,
) {
  if (
    review.revision !== proposal.revision ||
    review.to !== proposal.draft.to ||
    review.body !== proposal.draft.body
  ) {
    return {
      kind: 'unbound' as const,
      reason: 'Review the exact recipient and text before approval.',
    };
  }
  const fresh = await readFresh().catch(() => null);
  if (fresh?.kind !== 'proposal' || fresh.revision !== review.revision) {
    return {
      kind: 'stale' as const,
      reason:
        fresh?.kind === 'unavailable'
          ? fresh.reason
          : 'The proposal changed. Review the current appointments before approving.',
    };
  }

  return { kind: 'ready' as const, draft: fresh.draft };
}

export type HouseholdHandoffReader = (
  ownerId: string,
  timeZone: string,
  now: Date,
) => Promise<
  | (ConflictProposal & {
      deadline: Date;
      planRevision: string;
      isPublicationCurrent: () => Promise<boolean>;
    })
  | null
>;
