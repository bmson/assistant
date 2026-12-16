import { isDeepStrictEqual } from 'node:util';
import { emailIngestReadable } from './email-ingest-readiness.js';
import type { Records } from './records.js';
import type { VehicleServiceSignal } from './signals.js';
import { vehicleServiceFromMail } from './vehicle-service.js';

function uniqueBookingLink(rows: readonly VehicleServiceSignal[]) {
  const links = new Set(rows.flatMap(({ bookingUrl }) => (bookingUrl ? [bookingUrl] : [])));
  return links.size === 1 ? rows.find(({ bookingUrl }) => bookingUrl !== null) : undefined;
}

function earlierDueLink(
  events: readonly VehicleServiceSignal[],
  booking: VehicleServiceSignal,
  missed: VehicleServiceSignal,
) {
  const due = events.find(
    ({ revision, status }) => revision < booking.revision && status === 'due',
  );
  if (!due) return;
  const dueRows = events.filter(({ revision }) => revision === due.revision);
  if (
    dueRows.some(
      (row) =>
        row.status !== 'due' ||
        row.vehicle !== missed.vehicle ||
        row.ambiguousLink ||
        row.validFrom >= booking.validFrom,
    )
  )
    return;
  const link = uniqueBookingLink(dueRows);
  if (!link) return;

  // Only a continuous same-appointment history can carry a due reminder's link
  // across a missed notice that omits its own link.
  const intervening = events.filter(
    ({ revision }) => revision > due.revision && revision < missed.revision,
  );
  if (
    intervening.some(
      (row) =>
        (row.status !== 'booked' && row.status !== 'rebooked') ||
        row.vehicle !== missed.vehicle ||
        !isDeepStrictEqual(row.appointment, missed.appointment) ||
        row.ambiguousLink ||
        (row.bookingUrl !== null && row.bookingUrl !== link.bookingUrl) ||
        row.validFrom <= link.validFrom ||
        row.validFrom >= missed.validFrom,
    )
  )
    return;
  return { link, intervening };
}

export function vehicleCycleCards(rows: readonly VehicleServiceSignal[]) {
  const cycles = new Map<string, VehicleServiceSignal[]>();
  for (const row of rows) {
    const cycle = cycles.get(row.cycleIdentity) ?? [];
    cycle.push(row);
    cycles.set(row.cycleIdentity, cycle);
  }
  return [...cycles.values()].flatMap((events) => {
    events.sort(
      (a, b) =>
        b.revision - a.revision ||
        b.validFrom.localeCompare(a.validFrom) ||
        a.id.localeCompare(b.id),
    );
    const latest = events[0];
    if (!latest || (latest.status !== 'due' && latest.status !== 'missed')) return [];
    const current = events.filter(({ revision }) => revision === latest.revision);
    if (
      current.some(
        ({ status, vehicle, appointment, ambiguousLink }) =>
          status !== latest.status ||
          vehicle !== latest.vehicle ||
          !isDeepStrictEqual(appointment, latest.appointment) ||
          ambiguousLink,
      )
    )
      return [];
    const currentLink = uniqueBookingLink(current);
    let booking: VehicleServiceSignal | undefined;
    if (latest.status === 'missed') {
      const lastBookingRevision = events.find(
        ({ revision, status }) =>
          revision < latest.revision &&
          (status === 'booked' || status === 'rebooked' || status === 'completed'),
      )?.revision;
      const confirmations = events.filter(({ revision }) => revision === lastBookingRevision);
      const [previousBooking] = confirmations;
      if (
        !latest.appointment ||
        !previousBooking ||
        (previousBooking.status !== 'booked' && previousBooking.status !== 'rebooked') ||
        previousBooking.vehicle !== latest.vehicle ||
        previousBooking.validFrom >= latest.validFrom ||
        !isDeepStrictEqual(previousBooking.appointment, latest.appointment) ||
        confirmations.some(
          (event) =>
            event.status !== previousBooking.status ||
            event.vehicle !== previousBooking.vehicle ||
            !isDeepStrictEqual(event.appointment, latest.appointment),
        )
      )
        return [];
      booking = previousBooking;
    }
    const fallback =
      !currentLink && booking && current.every(({ bookingUrl }) => bookingUrl === null)
        ? earlierDueLink(events, booking, latest)
        : undefined;
    const linkSource = currentLink ?? fallback?.link;
    if (!linkSource?.bookingUrl) return [];

    return [
      {
        key: `vehicle-service:${latest.cycleIdentity}`,
        vehicle: latest.vehicle,
        url: linkSource.bookingUrl,
        missed: latest.status === 'missed',
        sources: [
          ...new Set([
            latest,
            linkSource,
            ...(booking ? [booking] : []),
            ...(fallback?.intervening ?? []),
          ]),
        ],
      },
    ];
  });
}

export type WeeklyVehicleCandidate = ReturnType<typeof vehicleCycleCards>[number];

export function vehicleSourceMatches(
  signal: VehicleServiceSignal,
  ingest: Records['emailIngest'],
  body: string,
) {
  return (
    ingest.admittedSourceId === signal.sourceRefs[0].id &&
    emailIngestReadable(ingest) &&
    isDeepStrictEqual(vehicleServiceFromMail(ingest, body, signal.sourceRefs[0].id), signal)
  );
}

export function vehicleServiceCard(candidate: WeeklyVehicleCandidate) {
  return {
    type: 'data-card',
    data: {
      kind: 'status',
      id: candidate.key,
      title: `${candidate.vehicle} maintenance due`,
      detail: candidate.missed
        ? 'The dealer reported that the service appointment was missed.'
        : 'A dealer reminder says this service is due.',
      link: { label: 'Book dealer service', url: candidate.url },
    },
  };
}
