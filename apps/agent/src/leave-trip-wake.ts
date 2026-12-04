import { leaveTripsEnabled } from '@assistant/config';
import {
  appleDirections,
  appleGeocodeVenue,
  type MapsFetch,
  mapKitCredentials,
  type Point,
} from '@assistant/core/maps';
import {
  type LeaveTripRouteReader,
  type LeaveTripWakeDeps,
  runLeaveTripWake,
} from '@assistant/core/proactive/leave-trip';
import {
  assertPostgresInstallationOwner,
  createPostgresLeaveTripRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresSavedPlacesRepository,
} from '@assistant/db';
import {
  createFirestoreLeaveTripRepository,
  createFirestoreSavedPlacesRepository,
  FirestorePulseRepository,
} from '@assistant/firestore';
import { leaveTripCalendar } from '@assistant/tools/modules/google';
import type { AgentDeps } from './deps.js';

function nearPoint(left: Point, right: Point) {
  const longitude = (left.lng - right.lng) * Math.cos((right.lat * Math.PI) / 180);
  return Math.hypot(left.lat - right.lat, longitude) < 0.0009;
}

export function leaveTripDirections(
  credentials: NonNullable<ReturnType<typeof mapKitCredentials>>,
  fetchImpl?: MapsFetch,
): LeaveTripRouteReader {
  return async ({ origin, destination, beforeDisclosure, clock }) => {
    const signal = AbortSignal.timeout(22_000);
    const geocode = (address: string) =>
      appleGeocodeVenue({
        address,
        credentials,
        signal,
        authorize: async () => {
          await beforeDisclosure();
          return true;
        },
        fetchImpl,
      });
    const from = await geocode(origin);
    if (!from) return null;
    const to = await geocode(destination);
    if (!to) return null;
    let sampledAt: Date | undefined;
    const route = await appleDirections({
      credentials,
      origin: from,
      originIsCurrent: false,
      originLabel: origin,
      destination: `${to.lat},${to.lng}`,
      mode: 'driving',
      signal,
      fetchImpl,
      beforeDirectionsRequest: async () => {
        await beforeDisclosure();
        sampledAt = clock();
      },
    });
    return sampledAt &&
      !('error' in route) &&
      nearPoint(from, route.origin) &&
      nearPoint(to, route.destination)
      ? { durationSeconds: route.durationSeconds, sampledAt }
      : null;
  };
}

export function configuredLeaveTripWake(deps: AgentDeps) {
  if (!leaveTripsEnabled(deps.config) || !deps.persistence) return undefined;
  const calendar = leaveTripCalendar(deps.config, deps.persistence);
  const credentials = mapKitCredentials(deps.config);
  if (!credentials) return undefined;
  const route = leaveTripDirections(credentials);
  const notify: LeaveTripWakeDeps['notify'] = (input) => deps.outOfBandNotifier.notifyOwner(input);
  const store = deps.firestoreStore;
  if (deps.config.PERSISTENCE_DRIVER === 'firestore') {
    if (!store) return undefined;
    const agentId = deps.config.FIRESTORE_AGENT_ID;
    const ports = {
      trips: createFirestoreLeaveTripRepository(store),
      places: createFirestoreSavedPlacesRepository(store),
      pulse: new FirestorePulseRepository(store),
      calendar: calendar.read,
      route,
      notify,
    };
    return () => runLeaveTripWake(ports, agentId);
  }
  const owner = () => assertPostgresInstallationOwner(deps.db);
  const ports = {
    trips: createPostgresLeaveTripRepository(deps.db),
    places: createPostgresSavedPlacesRepository(deps.db),
    pulse: createPostgresPulseAdmissionRepository(deps.db),
    calendar: calendar.read,
    route,
    notify,
  };
  return async () => runLeaveTripWake(ports, await owner());
}
