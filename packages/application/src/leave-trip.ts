import { randomUUID } from 'node:crypto';
import {
  type LeaveTripCalendarReader,
  type LeaveTripRecord,
  type LeaveTripRepository,
  leaveTripAddressHash,
  leaveTripPlaces,
  leaveTripSetup,
  type SavedPlacesRepository,
} from '@assistant/persistence';

type SetupPorts = {
  agentId: string;
  trips: LeaveTripRepository;
  places: Pick<SavedPlacesRepository, 'list'>;
  calendar: LeaveTripCalendarReader;
};

export async function saveLeaveTrip(ports: SetupPorts, input: unknown, now = new Date()) {
  const setup = leaveTripSetup.safeParse(input);
  if (!setup.success)
    return { error: 'Choose the event and both saved places, then confirm permission.' };
  const selected = setup.data;
  const { agentId, trips, places, calendar } = ports;
  const { record: current, generation } = await trips.read(agentId);
  if ((current?.plan.grantId ?? null) !== selected.expectedGrantId)
    return { error: 'This trip changed. Reload its saved details and try again.' };
  const source = await calendar(agentId, {
    calendarId: selected.calendarId,
    eventId: selected.eventId,
  });
  if (
    !source ||
    typeof source.event === 'string' ||
    source.connectionId !== selected.expectedConnectionId ||
    source.selectionRevision !== selected.expectedSelectionRevision ||
    Date.parse(source.event.start) <= +now ||
    source.event.start !== selected.expectedStart ||
    source.event.location !== selected.expectedLocation ||
    source.event.venueZone !== selected.expectedVenueZone
  )
    return {
      error:
        'The selected event changed or its in-person details could not be verified. Reload events.',
    };
  const { event, ...binding } = source;
  const plan = {
    ...binding,
    grantId: randomUUID(),
    approvedAt: now.toISOString(),
    occurrence: event,
    origin: selected.origin,
    destination: selected.destination,
    departureZone: selected.departureZone,
    destinationZone: selected.destinationZone,
  };
  const saved = await places.list(agentId);
  const endpoints = saved.generation === generation ? leaveTripPlaces(plan, saved.places) : null;
  if (!endpoints)
    return {
      error: 'Choose two current saved places. The destination must match the event location.',
    };
  const record: LeaveTripRecord = {
    agentId,
    revision: randomUUID(),
    plan: {
      ...plan,
      destinationAddressHash: leaveTripAddressHash(endpoints.destination.details.address),
    },
    status: 'checking',
    nextWakeAt: now.toISOString(),
    leaveBy: null,
    durationSeconds: null,
    trafficCheckedAt: null,
    outcome: null,
  };
  if (
    !(await trips.change({
      record,
      generation,
      expectedGrantId: selected.expectedGrantId,
      requireAuthority: true,
    }))
  )
    return {
      error: 'The trip could not be saved with the current Calendar and place permissions.',
    };
  const readback = await trips.read(agentId);
  return readback.record?.plan.grantId === record.plan.grantId && readback.generation === generation
    ? { record: readback.record }
    : { error: 'Trip save could not be confirmed. Reload the trip to check its status.' };
}

export async function revokeLeaveTrip(
  trips: LeaveTripRepository,
  agentId: string,
  grantId: string,
) {
  const { record: current, generation } = await trips.read(agentId);
  if (!current || current.plan.grantId !== grantId)
    return { error: 'This trip changed. Reload its saved details and try again.' };
  const record: LeaveTripRecord = {
    ...current,
    plan: { ...current.plan, grantId: randomUUID() },
    revision: randomUUID(),
    status: 'revoked',
    nextWakeAt: null,
    leaveBy: null,
    durationSeconds: null,
    trafficCheckedAt: null,
    outcome: null,
  };
  if (!(await trips.change({ record, generation, expectedGrantId: grantId })))
    return { error: 'The trip changed. Reload its saved details to check permission.' };
  const readback = await trips.read(agentId);
  return readback.record?.revision === record.revision
    ? { record: readback.record }
    : { error: 'Permission removal could not be confirmed. Reload the trip to check its status.' };
}

export function leaveTripSettingsView(record: LeaveTripRecord | null) {
  if (!record) return null;
  const { plan, status, leaveBy, nextWakeAt, durationSeconds, outcome } = record;
  return {
    grantId: plan.grantId,
    event: plan.occurrence,
    origin: plan.origin,
    destination: plan.destination,
    departureZone: plan.departureZone,
    destinationZone: plan.destinationZone,
    status,
    leaveBy,
    nextWakeAt,
    durationSeconds,
    outcome,
  };
}
