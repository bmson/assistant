import { randomUUID } from 'node:crypto';
import {
  LEAVE_TRIP_BUFFER_MS,
  LEAVE_TRIP_FRESH_MS,
  LEAVE_TRIP_TOLERANCE_MS,
  type LeaveTripCalendarReader,
  type LeaveTripOccurrence,
  type LeaveTripPlan,
  type LeaveTripRecord,
  type LeaveTripRepository,
  leaveTripMomentKey,
  leaveTripPlaces,
  notificationDeliveryKey,
  type PulseRepository,
  type SavedPlacesRepository,
} from '@assistant/persistence';
import { collapseWhitespace, truncateAtBoundary } from '../owner-text.js';
import type { ProactiveNotifier } from './notify.js';
import { existingFixedLeaveLeadKeys } from './pulse.js';

const minute = 60_000;
const horizon = 6 * 60 * minute;
const lease = 45_000;

export type LeaveTripRouteReader = (input: {
  origin: string;
  destination: string;
  beforeDisclosure: () => Promise<void>;
  clock: () => Date;
}) => Promise<{ durationSeconds: number; sampledAt: Date } | null>;

export interface LeaveTripWakeDeps {
  trips: LeaveTripRepository;
  places: Pick<SavedPlacesRepository, 'list'>;
  calendar: LeaveTripCalendarReader;
  route: LeaveTripRouteReader;
  pulse: Pick<PulseRepository, 'admitNotice'>;
  notify?: ProactiveNotifier;
}

export function leaveTripLocalTime(value: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(value));
}

function sameEvent(left: LeaveTripOccurrence, right: LeaveTripOccurrence) {
  return (
    left.calendarId === right.calendarId &&
    left.eventId === right.eventId &&
    left.originalStart === right.originalStart &&
    left.uid === right.uid
  );
}

export async function runLeaveTripWake(
  deps: LeaveTripWakeDeps,
  agentId: string,
  clock = () => new Date(),
) {
  const { record, generation } = await deps.trips.read(agentId);
  const now = clock();
  if (!record?.nextWakeAt || Date.parse(record.nextWakeAt) > +now) return 'idle';
  const claimed = {
    ...record,
    revision: randomUUID(),
    nextWakeAt: new Date(+now + lease).toISOString(),
  };
  if (
    !(await deps.trips.change({ record: claimed, expectedRevision: record.revision, generation }))
  )
    return 'contended';

  const change = async (patch: Partial<LeaveTripRecord>) =>
    deps.trips.change({
      record: { ...claimed, ...patch, revision: randomUUID() },
      expectedRevision: claimed.revision,
      generation,
    });
  const finish = async (status: LeaveTripRecord['status'], outcome: string) => {
    const saved = await change({ status, nextWakeAt: null, outcome });
    return saved ? outcome : 'contended';
  };
  const reschedule = async (wakeAt: number, patch: Partial<LeaveTripRecord>) => {
    const saved = await change({ ...patch, nextWakeAt: new Date(wakeAt).toISOString() });
    return saved ? 'scheduled' : 'contended';
  };
  const readSource = async () => {
    const current = await deps.trips.read(agentId);
    if (current.generation !== generation || current.record?.revision !== claimed.revision)
      return null;
    const source = await deps.calendar(agentId, claimed.plan.occurrence, claimed.plan);
    if (
      !source ||
      source.connectionId !== claimed.plan.connectionId ||
      source.subject !== claimed.plan.subject ||
      source.selectionRevision !== claimed.plan.selectionRevision
    )
      return null;
    return source.event;
  };
  const readPlaces = async (plan: LeaveTripPlan) => {
    const saved = await deps.places.list(agentId);
    return saved.generation === generation ? leaveTripPlaces(plan, saved.places) : null;
  };

  try {
    const event = await readSource();
    if (event === 'cancelled') return finish('cancelled', 'event-cancelled');
    if (!event || event === 'ineligible' || !sameEvent(event, claimed.plan.occurrence))
      return finish('needs-review', 'event-or-permission-unconfirmed');
    const start = Date.parse(event.start);
    const plan = { ...claimed.plan, occurrence: event };
    const places = await readPlaces(plan);
    if (!places) return finish('needs-review', 'confirmed-place-changed');
    if (start <= +clock()) return finish('missed', 'event-started');
    if (start - +clock() > horizon)
      return reschedule(start - horizon, {
        plan,
        status: 'checking',
        leaveBy: null,
        durationSeconds: null,
        trafficCheckedAt: null,
        outcome: null,
      });
    if (
      event.start !== claimed.plan.occurrence.start ||
      event.location !== claimed.plan.occurrence.location
    ) {
      // Record the new occurrence before working on it. The old lease can no
      // longer admit a notice, including when another worker saw it in flight.
      return reschedule(+clock(), {
        plan,
        status: 'checking',
        leaveBy: null,
        durationSeconds: null,
        trafficCheckedAt: null,
        outcome: 'event-moved',
      });
    }

    const verify = async () => {
      const latest = await readSource();
      if (latest === 'cancelled') return 'cancelled';
      if (!latest || typeof latest === 'string' || !sameEvent(latest, event)) return 'unconfirmed';
      if (
        latest.start !== event.start ||
        latest.location !== event.location ||
        latest.venueZone !== event.venueZone ||
        latest.title !== event.title ||
        latest.end !== event.end
      )
        return 'changed';
      if (!(await readPlaces(plan))) return 'unconfirmed';
      const current = await deps.trips.read(agentId);
      return current.generation === generation && current.record?.revision === claimed.revision
        ? 'current'
        : 'unconfirmed';
    };
    let changed: Awaited<ReturnType<typeof verify>> = 'current';
    const retry = () => {
      const bound = claimed.leaveBy ? Date.parse(claimed.leaveBy) + LEAVE_TRIP_TOLERANCE_MS : start;
      return +clock() >= bound
        ? finish('missed', 'traffic-unavailable-at-deadline')
        : reschedule(Math.min(+clock() + 15_000, bound), { outcome: 'traffic-unavailable' });
    };
    let sample: Awaited<ReturnType<LeaveTripRouteReader>>;
    try {
      sample = await deps.route({
        origin: places.origin.details.address,
        destination: places.destination.details.address,
        clock,
        beforeDisclosure: async () => {
          changed = await verify();
          if (changed !== 'current') throw new Error('Leave trip authority changed');
        },
      });
    } catch {
      sample = null;
    }
    // A provider error is independent of an observed cancellation or move.
    if (changed === 'current') changed = await verify();
    if (changed === 'cancelled') return finish('cancelled', 'event-cancelled');
    if (changed === 'changed') return reschedule(+clock(), { outcome: 'event-changed' });
    if (changed !== 'current') return finish('needs-review', 'event-or-permission-unconfirmed');

    const at = clock();
    const age = sample ? +at - +sample.sampledAt : NaN;
    if (
      !sample ||
      !Number.isSafeInteger(sample.durationSeconds) ||
      sample.durationSeconds <= 0 ||
      !(age >= 0 && age < LEAVE_TRIP_FRESH_MS)
    )
      return retry();
    const due = start - sample.durationSeconds * 1000 - LEAVE_TRIP_BUFFER_MS;
    const leaveBy = new Date(due).toISOString();
    const durationSeconds = sample.durationSeconds;
    if (+at < due) {
      const interval = due - +at > 10 * minute ? 10 * minute : minute;
      return reschedule(Math.min(due, +at + interval), {
        plan,
        leaveBy,
        durationSeconds,
        trafficCheckedAt: sample.sampledAt.toISOString(),
        status: 'scheduled',
        outcome: null,
      });
    }
    if (+at >= due + LEAVE_TRIP_TOLERANCE_MS) return finish('missed', 'deadline-missed');
    const key = leaveTripMomentKey(agentId, plan);
    const departure = leaveTripLocalTime(leaveBy, plan.departureZone);
    const venueStart = leaveTripLocalTime(event.start, plan.destinationZone);
    const origin = collapseWhitespace(places.origin.details.label);
    const destination = collapseWhitespace(places.destination.details.label);
    const title = collapseWhitespace(event.title);
    const duration = Math.ceil(durationSeconds / 60);
    const summary = `Leave by ${departure} from ${origin} for ${title} at ${destination}. The event starts ${venueStart}. Apple Maps estimates a ${duration}-minute drive. The leave-by time includes a 10-minute buffer.`;
    const notice = await deps.pulse.admitNotice({
      agentId,
      now: at,
      observationFence: generation,
      pacing: {
        dailyCap: 6,
        gapSince: new Date(+at - 60 * minute),
        windowSince: new Date(+at - 24 * 60 * minute),
      },
      moment: { kind: 'leave-by', key, summary: truncateAtBoundary(summary, 400) },
      leaveTripSource: {
        revision: claimed.revision,
        leaveBy,
        durationSeconds,
        sampledAt: sample.sampledAt.toISOString(),
        fixedLeadKeys: existingFixedLeaveLeadKeys(event),
      },
      notice: {
        text: summary,
        extraParts: [
          {
            type: 'data-card',
            data: {
              kind: 'proactive-alert',
              id: key,
              category: 'event',
              urgencyLabel: 'Leave by',
              title,
              summary,
              startsAt: event.start,
              timeZone: plan.destinationZone,
              details: [
                { label: 'Leave by', value: departure },
                { label: 'Event starts', value: venueStart },
                { label: 'Drive and buffer', value: `${duration} min drive + 10 min buffer` },
              ],
            },
          },
        ],
      },
    });
    if (notice.status !== 'persisted')
      return finish(notice.status === 'stale-source' ? 'needs-review' : 'held', notice.status);

    const snapshot = await deps.trips.read(agentId);
    const published = snapshot.record;
    if (
      snapshot.generation !== generation ||
      published?.status !== 'published' ||
      published.plan.grantId !== plan.grantId ||
      published.leaveBy !== leaveBy
    )
      return 'published';
    let outcome = 'push-unavailable';
    if (+clock() >= due + LEAVE_TRIP_TOLERANCE_MS) {
      outcome = 'push-window-expired';
    } else if (deps.notify) {
      try {
        const result = await deps.notify({
          deliveryKey: notificationDeliveryKey('leave-by-push', key),
          urgency: 'ambient',
          conversationId: notice.conversationId,
          text: 'It’s time to leave. Open Assistant for your trip details.',
        });
        const legs =
          result?.legs.filter(({ channel }) => channel !== 'dashboard' && channel !== 'sms') ?? [];
        outcome = legs.some(({ status }) => status === 'delivered')
          ? 'push-acknowledged'
          : legs.some(({ status }) => status === 'held')
            ? 'push-held'
            : legs.some(({ status }) => status === 'pending')
              ? 'push-pending'
              : legs.some(({ status }) => status === 'failed')
                ? 'push-failed'
                : 'push-unconfirmed';
      } catch {
        outcome = 'push-unconfirmed';
      }
    }
    await deps.trips.change({
      record: { ...published, revision: randomUUID(), outcome },
      generation,
      expectedRevision: published.revision,
    });
    return 'published';
  } catch {
    const bound = claimed.leaveBy
      ? Date.parse(claimed.leaveBy) + LEAVE_TRIP_TOLERANCE_MS
      : Date.parse(claimed.plan.occurrence.start);
    if (+clock() >= bound) return finish('missed', 'source-unavailable-at-deadline');
    // Keep the lease recoverable on storage or Calendar failures.
    return 'retry';
  }
}
