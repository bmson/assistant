import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { leaveTripsEnabled } from '@assistant/config';
import {
  calendarDisplayProjection,
  hasPrivateCalendarTopic,
} from '@assistant/core/calendar-disclosure';
import { householdAgendaEvents } from '@assistant/core/household-conflict';
import { mapKitCredentials } from '@assistant/core/maps';
import type { HouseholdTravelReviewReader } from '@assistant/core/proactive/household-travel-review';
import {
  createPostgresLeaveTripRepository,
  createPostgresSavedPlacesRepository,
} from '@assistant/db';
import {
  createFirestoreLeaveTripRepository,
  createFirestoreSavedPlacesRepository,
} from '@assistant/firestore';
import {
  LEAVE_TRIP_BUFFER_MS,
  leaveTripAddressHash,
  leaveTripAddressKey,
  leaveTripPlaces,
  nextCivilDay,
  ownerLocalDay,
} from '@assistant/persistence';
import { leaveTripCalendar, selectedHouseholdAgendaReader } from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';
import { leaveTripDirections } from './leave-trip-wake.js';

const hour = 3_600_000;

/** Read-only findings for an explicitly approved trip. Its own wake controls any interrupt. */
export function householdTravelReviewReader(
  deps: AgentDeps,
): HouseholdTravelReviewReader | undefined {
  if (
    !deps.persistence ||
    !leaveTripsEnabled(deps.config) ||
    deps.config.RESTORE_REHEARSAL ||
    deps.config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    (deps.config.PERSISTENCE_DRIVER === 'firestore' && !deps.firestoreStore)
  )
    return undefined;
  const store = deps.firestoreStore;
  const trips = store
    ? createFirestoreLeaveTripRepository(store)
    : createPostgresLeaveTripRepository(deps.db);
  const places = store
    ? createFirestoreSavedPlacesRepository(store)
    : createPostgresSavedPlacesRepository(deps.db);
  const calendar = leaveTripCalendar(deps.config, deps.persistence);
  const agenda = selectedHouseholdAgendaReader(deps.config, deps.persistence);
  const credentials = mapKitCredentials(deps.config);
  const directions = credentials && leaveTripDirections(credentials);

  return async ({ agentId, timeZone, now, slot }) => {
    const { record, generation } = await trips.read(agentId);
    if (!record || !['checking', 'scheduled'].includes(record.status)) return null;
    const { plan } = record;
    const target = plan.occurrence;
    const start = Date.parse(target.start);
    const day = ownerLocalDay(timeZone, now);
    const tripDay = ownerLocalDay(timeZone, new Date(start));
    const advance = tripDay === nextCivilDay(nextCivilDay(day));
    if (
      start <= +now ||
      (slot === 'evening' ? tripDay !== nextCivilDay(day) : tripDay !== day && !advance)
    )
      return null;

    const currentPlan = async () => {
      const saved = await trips.read(agentId);
      return (
        saved.generation === generation &&
        saved.record &&
        ['checking', 'scheduled'].includes(saved.record.status) &&
        isDeepStrictEqual(saved.record.plan, plan)
      );
    };
    const readTrip = async () => {
      if (!(await currentPlan())) return null;
      const source = await calendar.read(agentId, target, plan);
      if (!isDeepStrictEqual(source?.event, target)) return null;
      const saved = await places.list(agentId);
      const endpoints =
        saved.generation === generation ? leaveTripPlaces(plan, saved.places) : null;
      return endpoints &&
        leaveTripAddressHash(endpoints.destination.details.address) ===
          plan.destinationAddressHash &&
        (await currentPlan())
        ? endpoints
        : null;
    };

    const readEvents = async () =>
      householdAgendaEvents(
        await agenda({
          agentId,
          timeMin: new Date(start - 2 * hour),
          timeMax: new Date(Date.parse(target.end)),
        }),
      );
    const endpoints = await readTrip();
    if (!endpoints) return null;
    const selectConflict = (events: ReturnType<typeof householdAgendaEvents>) => {
      if (!events) return null;
      const candidates = events.filter(
        (event) =>
          event.eventId &&
          (event.calendarId !== target.calendarId || event.eventId !== target.eventId) &&
          (!target.uid || event.iCalUID !== target.uid) &&
          event.status === 'confirmed' &&
          event.blocksTime === true &&
          !event.allDay &&
          Date.parse(event.start) < start &&
          Date.parse(event.end) > +now,
      );
      const overlapping = candidates.filter((event) => Date.parse(event.end) > start);
      const atOrigin = (location?: string) =>
        Boolean(
          location &&
            [endpoints.origin.details.label, endpoints.origin.details.address].some(
              (known) => leaveTripAddressKey(known) === leaveTripAddressKey(location),
            ),
        );
      const preceding = candidates.filter(
        (event) => atOrigin(event.location) && Date.parse(event.end) <= start,
      );
      return overlapping.length === 1
        ? overlapping[0]
        : overlapping.length === 0 && slot === 'morning' && preceding.length === 1
          ? preceding[0]
          : undefined;
    };
    const displayConflict = (events: ReturnType<typeof householdAgendaEvents>) => {
      const event = selectConflict(events);
      if (!events || !event) return null;
      const targetEvent = {
        summary: target.title,
        location: target.location,
        eventId: target.eventId,
        iCalUID: target.uid,
        originalStartTime: target.originalStart,
        start: target.start,
      };
      const privacy = calendarDisplayProjection<object>([...events, targetEvent]);
      const privateTarget = privacy.isPrivate(targetEvent);
      return {
        event,
        eventLabel: privacy.isPrivate(event) ? 'Busy' : event.summary,
        targetLabel: privateTarget ? 'Busy' : target.title,
        venueLabel:
          privateTarget || hasPrivateCalendarTopic(endpoints.destination.details.label)
            ? null
            : endpoints.destination.details.label,
      };
    };
    const conflict = displayConflict(await readEvents());
    if (!conflict) return null;
    const { event, targetLabel, venueLabel } = conflict;

    let travel: { driveMinutes: number; leaveBy: number } | undefined;
    if (Date.parse(event.end) <= start) {
      if (!directions) return null;
      const route = await directions({
        origin: endpoints.origin.details.address,
        destination: endpoints.destination.details.address,
        clock: () => new Date(),
        beforeDisclosure: async () => {
          if (!(await readTrip())) throw new Error('Leave-trip authority changed');
        },
      });
      if (
        !route ||
        Date.parse(event.end) + route.durationSeconds * 1000 + LEAVE_TRIP_BUFFER_MS <= start
      )
        return null;
      travel = {
        driveMinutes: Math.ceil(route.durationSeconds / 60),
        leaveBy: start - route.durationSeconds * 1000 - LEAVE_TRIP_BUFFER_MS,
      };
    }
    const eventTitle =
      conflict.eventLabel.replace(/\s+/g, ' ').trim().slice(0, 100) || 'Calendar commitment';
    const time = new Intl.DateTimeFormat('en-US', {
      timeZone: plan.destinationZone,
      timeStyle: 'short',
    });
    const title =
      slot === 'evening'
        ? 'Tomorrow’s trip overlaps another commitment'
        : 'Household conflict proposal';
    const summary = travel
      ? `${eventTitle} ends at ${time.format(Date.parse(event.end))}. To reach ${targetLabel} at ${time.format(start)}, the current drive estimate of ${travel.driveMinutes} minutes plus a 10-minute buffer calls for leaving by ${time.format(travel.leaveBy)}. Confirm coverage for the earlier commitment or adjust the appointment.`
      : `${eventTitle} overlaps ${targetLabel} at ${time.format(start)}${venueLabel ? ` (${venueLabel})` : ''}. ${!event.location?.trim() ? `Confirm the location for ${eventTitle} and who can cover each commitment.` : 'Confirm who can cover each commitment.'}`;
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          plan.grantId,
          target.start,
          event.calendarId,
          event.eventId,
          event.start,
          event.end,
          day,
          slot,
        ]),
      )
      .digest('hex');
    return {
      part: {
        type: 'data-card',
        data: {
          kind: 'proactive-alert',
          id: `${slot === 'evening' ? 'conference-heads-up' : 'conflict-proposal'}:${key}`,
          category: 'event',
          urgencyLabel: slot === 'evening' ? 'Tomorrow' : 'Check coverage',
          title,
          summary,
        },
      },
      startsAt: target.start,
      grantId: plan.grantId,
      sources: [target, event].map(({ calendarId, eventId, start }) => ({
        calendarId,
        eventId,
        start,
      })),
      async stillCurrent() {
        if (!(await readTrip())) return false;
        const current = await readEvents();
        return Boolean(isDeepStrictEqual(displayConflict(current), conflict) && (await readTrip()));
      },
    };
  };
}
