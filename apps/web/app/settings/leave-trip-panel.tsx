'use client';

import type { leaveTripSettingsView } from '@assistant/application/leave-trip';
import type { ActiveSavedPlace, LeaveTripOption } from '@assistant/persistence';
import { type FormEvent, useState, useTransition } from 'react';
import { btn, Card, SectionHeading } from '@/lib/ui';
import {
  confirmLeaveTrip,
  listLeaveTripEvents,
  removeLeaveTripPermission,
} from './leave-trip-action';

type Trip = ReturnType<typeof leaveTripSettingsView>;
const field = 'rounded-lg border border-edge bg-surface px-3 py-2';

const statusText = {
  checking: 'Trip saved. Checking the event and drive time.',
  scheduled: 'Leave notice scheduled.',
  'needs-review': 'Trip needs review. Check the event, places, and permission.',
  cancelled: 'The Calendar event was cancelled. The leave notice is off.',
  revoked: 'Route permission withdrawn. The leave notice is off.',
  missed: 'The timing window passed before a leave notice could be prepared.',
  held: 'The leave notice was held by the notice policy or an existing notice.',
  published: 'Leave notice saved in your assistant chat.',
};

function localTime(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(value));
}

export function LeaveTripPanel({
  initial,
  places,
  defaultZone,
  setupEnabled,
}: {
  initial: Trip;
  places: readonly ActiveSavedPlace[];
  defaultZone: string;
  setupEnabled: boolean;
}) {
  const [events, setEvents] = useState<LeaveTripOption[]>();
  const [eventIndex, setEventIndex] = useState('');
  const [originId, setOriginId] = useState('');
  const [destinationId, setDestinationId] = useState('');
  const [departureZone, setDepartureZone] = useState(defaultZone);
  const [destinationZone, setDestinationZone] = useState('');
  const [approvedTrip, setApprovedTrip] = useState('');
  const [error, setError] = useState('');
  const [pending, start] = useTransition();
  const event = eventIndex === '' ? undefined : events?.[Number(eventIndex)];
  const origin = places.find(({ id }) => id === originId);
  const destination = places.find(({ id }) => id === destinationId);
  const tripToApprove =
    event && origin && destination && origin.id !== destination.id
      ? JSON.stringify([
          initial?.grantId ?? null,
          event.calendarId,
          event.eventId,
          event.connectionId,
          event.selectionRevision,
          event.start,
          event.location,
          event.venueZone,
          origin.id,
          origin.revision,
          departureZone,
          destination.id,
          destination.revision,
          destinationZone,
        ])
      : '';
  const approved = tripToApprove !== '' && approvedTrip === tripToApprove;

  const savedOrigin =
    initial &&
    places.find(
      ({ id, revision }) => id === initial.origin.id && revision === initial.origin.revision,
    );
  const savedDestination =
    initial &&
    places.find(
      ({ id, revision }) =>
        id === initial.destination.id && revision === initial.destination.revision,
    );

  function chooseEvents() {
    setError('');
    start(async () => {
      const result = await listLeaveTripEvents();
      if (!result.events) setError(result.error ?? 'Events could not be loaded.');
      else {
        setEvents(result.events);
        setEventIndex('');
        setApprovedTrip('');
      }
    });
  }

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!setupEnabled || !event || !origin || !destination || !approved) return;
    setError('');
    start(async () => {
      const result = await confirmLeaveTrip({
        calendarId: event.calendarId,
        eventId: event.eventId,
        expectedConnectionId: event.connectionId,
        expectedSelectionRevision: event.selectionRevision,
        expectedStart: event.start,
        expectedLocation: event.location,
        expectedVenueZone: event.venueZone,
        origin: { id: origin.id, revision: origin.revision },
        destination: { id: destination.id, revision: destination.revision },
        departureZone,
        destinationZone,
        approved,
        expectedGrantId: initial?.grantId ?? null,
      });
      if ('error' in result) setError(result.error ?? 'The trip could not be saved.');
      else {
        setEvents(undefined);
        setApprovedTrip('');
      }
    });
  }

  return (
    <section
      id="leave-times"
      className="grid gap-4 border-t border-edge/70 pt-8"
      aria-busy={pending}
    >
      <SectionHeading title="Leave times" />
      {initial ? (
        <Card className="grid gap-2">
          <h3 className="font-medium">{initial.event.title}</h3>
          <p className="text-sm text-muted">
            {localTime(initial.event.start, initial.destinationZone)} · {initial.event.location}
          </p>
          {savedOrigin && savedDestination ? (
            <p className="text-sm text-muted">
              From {savedOrigin.details.label} to {savedDestination.details.label}
            </p>
          ) : null}
          <p className="text-sm" role="status">
            {statusText[initial.status]}
          </p>
          {initial.status === 'scheduled' && initial.leaveBy ? (
            <p className="text-sm">
              Estimated leave-by {localTime(initial.leaveBy, initial.departureZone)}
            </p>
          ) : null}
          {initial.outcome === 'push-held' ? (
            <p className="text-sm">Phone alert held by your notification settings.</p>
          ) : null}
          {initial.status !== 'revoked' ? (
            <div>
              <button
                type="button"
                className={btn.outline}
                disabled={pending}
                onClick={() => {
                  setError('');
                  start(async () => {
                    const result = await removeLeaveTripPermission(initial.grantId);
                    if ('error' in result)
                      setError(result.error ?? 'Permission could not be withdrawn.');
                    else {
                      setEvents(undefined);
                      setApprovedTrip('');
                    }
                  });
                }}
              >
                Withdraw route permission
              </button>
            </div>
          ) : null}
        </Card>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm">
          {error}
        </p>
      ) : null}
      {!setupEnabled ? null : places.length < 2 ? (
        <p className="text-sm text-muted">
          Add the departure point and venue in Saved places to plan a trip.
        </p>
      ) : (
        <div>
          <button type="button" className={btn.outline} disabled={pending} onClick={chooseEvents}>
            {pending && !events ? 'Loading…' : 'Find upcoming events'}
          </button>
        </div>
      )}
      {events?.length === 0 ? (
        <p className="text-sm text-muted">
          No eligible in-person events were found on your selected calendars this week.
        </p>
      ) : null}
      {setupEnabled && events?.length ? (
        <Card>
          <form className="grid gap-4" onSubmit={save}>
            <label className="grid gap-1 text-sm font-medium">
              In-person event
              <select
                className={field}
                required
                value={eventIndex}
                onChange={(e) => {
                  setEventIndex(e.target.value);
                  setDestinationZone(events[Number(e.target.value)]?.venueZone ?? '');
                  setApprovedTrip('');
                }}
              >
                <option value="">Choose an event</option>
                {events.map((item, index) => (
                  <option key={JSON.stringify([item.calendarId, item.eventId])} value={index}>
                    {item.title} · {localTime(item.start, item.venueZone)} · {item.location}
                  </option>
                ))}
              </select>
            </label>
            {(
              [
                ['Depart from', originId, setOriginId],
                ['Event venue', destinationId, setDestinationId],
              ] as const
            ).map(([label, value, setter]) => (
              <label key={label} className="grid gap-1 text-sm font-medium">
                {label}
                <select
                  className={field}
                  required
                  value={value}
                  onChange={(e) => {
                    setter(e.target.value);
                    setApprovedTrip('');
                  }}
                >
                  <option value="">Choose a saved place</option>
                  {places.map(({ id, details }) => (
                    <option key={id} value={id}>
                      {details.label} · {details.address}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <label className="grid gap-1 text-sm font-medium">
              Departure time zone
              <input
                className={field}
                required
                maxLength={80}
                value={departureZone}
                onChange={(e) => {
                  setDepartureZone(e.target.value);
                  setApprovedTrip('');
                }}
                aria-describedby="leave-trip-zone-example"
              />
              <span className="font-normal text-muted" id="leave-trip-zone-example">
                Use a name such as America/Denver.
              </span>
            </label>
            <label className="grid gap-1 text-sm font-medium">
              Venue time zone
              <input
                className={field}
                required
                maxLength={80}
                value={destinationZone}
                onChange={(e) => {
                  setDestinationZone(e.target.value);
                  setApprovedTrip('');
                }}
                aria-describedby="leave-trip-zone-example"
              />
            </label>
            {event && origin && destination && origin.id !== destination.id ? (
              <label className="flex items-start gap-2 text-sm">
                <input
                  className="mt-1"
                  type="checkbox"
                  required
                  checked={approved}
                  onChange={(e) => setApprovedTrip(e.target.checked ? tripToApprove : '')}
                />
                <span>
                  I’ll attend in person and leave from {origin.details.label}. Allow Assistant to
                  share both saved addresses with Apple Maps for this trip’s leave notice.
                </span>
              </label>
            ) : null}
            <div>
              <button className={btn.outline} type="submit" disabled={pending || !approved}>
                {initial && initial.status !== 'revoked'
                  ? 'Replace saved trip'
                  : 'Save leave notice'}
              </button>
            </div>
          </form>
        </Card>
      ) : null}
    </section>
  );
}
