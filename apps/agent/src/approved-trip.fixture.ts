import { randomUUID } from 'node:crypto';
import { saveLeaveTrip } from '@assistant/application/leave-trip';
import { updateSavedPlace } from '@assistant/application/saved-places';
import {
  createPostgresLeaveTripRepository,
  createPostgresSavedPlacesRepository,
} from '@assistant/db';
import {
  createFirestoreLeaveTripRepository,
  createFirestoreSavedPlacesRepository,
} from '@assistant/firestore';
import { leaveTripCalendar } from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';

export function approvedTripFixture(runtime: AgentDeps, agentId: string) {
  if (!runtime.persistence) throw new Error('Fixture requires the ordinary Calendar connection');
  const store = runtime.firestoreStore;
  const trips = store
    ? createFirestoreLeaveTripRepository(store)
    : createPostgresLeaveTripRepository(runtime.db);
  const places = store
    ? createFirestoreSavedPlacesRepository(store)
    : createPostgresSavedPlacesRepository(runtime.db);
  const calendar = leaveTripCalendar(runtime.config, runtime.persistence);
  async function place(label: string, address: string) {
    const ref = { id: randomUUID(), revision: randomUUID() };
    const saved = await updateSavedPlace(places, agentId, {
      ...ref,
      generation: null,
      expectedRevision: null,
      details: { category: 'venue', label, address },
    });
    if (!('snapshot' in saved)) throw new Error('Failed to save fictional place');
    return ref;
  }
  return {
    trips,
    async prepare(input: {
      calendarId: string;
      eventId: string;
      start: Date;
      zone: string;
      origin: string;
      originLabel: string;
      venue: string;
      address: string;
    }) {
      const departure = await place(input.originLabel, input.origin);
      const destination = await place(input.venue, input.address);
      return async (now: Date) => {
        const current = await trips.read(agentId);
        const presented = await calendar.read(agentId, input);
        if (!presented || typeof presented.event === 'string')
          throw new Error('The selected Calendar occurrence was unavailable for confirmation');
        const saved = await saveLeaveTrip(
          { agentId, trips, places, calendar: calendar.read },
          {
            approved: true,
            calendarId: input.calendarId,
            eventId: input.eventId,
            origin: departure,
            destination,
            departureZone: input.zone,
            destinationZone: input.zone,
            expectedVenueZone: input.zone,
            expectedStart: input.start.toISOString(),
            expectedLocation: input.venue,
            expectedGrantId: current.record?.plan.grantId ?? null,
            expectedConnectionId: presented.connectionId,
            expectedSelectionRevision: presented.selectionRevision,
          },
          now,
        );
        if (!saved.record) throw new Error(saved.error);
        return saved.record;
      };
    },
  };
}
