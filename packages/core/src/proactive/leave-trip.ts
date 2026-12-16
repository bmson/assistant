import { randomUUID } from 'node:crypto';
import {
  isPingSuppression,
  LEAVE_TRIP_BUFFER_MS,
  LEAVE_TRIP_FRESH_MS,
  LEAVE_TRIP_PUSH_TEXT,
  LEAVE_TRIP_TOLERANCE_MS,
  type LeaveTripCalendarReader,
  type LeaveTripOccurrence,
  type LeaveTripPhoneTarget,
  type LeaveTripPlan,
  type LeaveTripRecord,
  type LeaveTripRepository,
  leaveTripMomentKey,
  leaveTripPlaces,
  leaveTripPushKey,
  MOMENT_HORIZON_HOURS,
  type PulseRepository,
  type SavedPlacesRepository,
  scoreEligibleMoment,
} from '@assistant/persistence';
import { collapseWhitespace, truncateAtBoundary } from '../owner-text.js';
import type { ProactiveNotifier } from './notify.js';
import { existingFixedLeaveLeadKeys } from './pulse.js';

const minute = 60_000;
const horizon = MOMENT_HORIZON_HOURS.interrupt * 60 * minute;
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

/** The durable row is the source of scheduling truth after callbacks and failed enqueues. */
export async function dispatchLeaveTripWake(
  deps: LeaveTripWakeDeps,
  agentId: string,
  enqueue: (revision: string, dueAt: string) => Promise<void>,
  clock = () => new Date(),
  expectedRevision?: string,
) {
  const result = await runLeaveTripWake(deps, agentId, clock, expectedRevision);
  if ((expectedRevision && result === 'idle') || result === 'early') return result;
  const { record } = await deps.trips.read(agentId);
  if (record?.nextWakeAt && (await deps.trips.alertsEnabled(agentId)))
    await enqueue(record.revision, record.nextWakeAt);
  return result;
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

function sameOccurrenceDetails(left: LeaveTripOccurrence, right: LeaveTripOccurrence) {
  return (
    left.start === right.start &&
    left.end === right.end &&
    left.location === right.location &&
    left.venueZone === right.venueZone &&
    left.title === right.title
  );
}

/** Revalidate the published notice, occurrence and independent grant before a phone attempt. */
export async function leaveTripPushDeadline(
  trips: Pick<LeaveTripRepository, 'deliveryRecord'>,
  calendar: LeaveTripCalendarReader,
  agentId: string,
  deliveryKey: string,
  now: Date,
  target: LeaveTripPhoneTarget,
) {
  const record = await trips.deliveryRecord(agentId, deliveryKey, target);
  if (!record?.leaveBy) return null;
  const leaveBy = Date.parse(record.leaveBy);
  const deadline = leaveBy + LEAVE_TRIP_TOLERANCE_MS;
  if (+now < leaveBy || +now >= deadline) return null;
  const { plan } = record;
  const source = await calendar(agentId, plan.occurrence, plan);
  const event = source?.event;
  if (
    !event ||
    typeof event === 'string' ||
    source.connectionId !== plan.connectionId ||
    source.subject !== plan.subject ||
    source.selectionRevision !== plan.selectionRevision ||
    !sameEvent(event, plan.occurrence) ||
    !sameOccurrenceDetails(event, plan.occurrence)
  )
    return null;
  return (await trips.deliveryRecord(agentId, deliveryKey, target)) ? deadline : null;
}

export async function runLeaveTripWake(
  deps: LeaveTripWakeDeps,
  agentId: string,
  clock = () => new Date(),
  expectedRevision?: string,
) {
  const { record, generation } = await deps.trips.read(agentId);
  const now = clock();
  if (!record?.nextWakeAt || (expectedRevision && record.revision !== expectedRevision))
    return 'idle';
  if (Date.parse(record.nextWakeAt) > +now) return expectedRevision ? 'early' : 'idle';
  if (!(await deps.trips.alertsEnabled(agentId))) return 'preference-held';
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
    if (!sameOccurrenceDetails(event, claimed.plan.occurrence)) {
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

    const pause = () => reschedule(+clock(), { outcome: 'preference-held' });
    const verify = async () => {
      if (!(await deps.trips.alertsEnabled(agentId))) return 'disabled';
      const latest = await readSource();
      if (latest === 'cancelled') return 'cancelled';
      if (!latest || typeof latest === 'string' || !sameEvent(latest, event)) return 'unconfirmed';
      if (!sameOccurrenceDetails(latest, event)) return 'changed';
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
    if (changed === 'disabled') return pause();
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
    // The measured time left to act qualifies this dedicated departure.
    // Source and preference are confirmed above; admission checks novelty atomically.
    const score = scoreEligibleMoment('leave-by', {
      urgency: (due + LEAVE_TRIP_TOLERANCE_MS - +at) / LEAVE_TRIP_TOLERANCE_MS,
      confidence: 1,
      novelty: 1,
      preference: 1,
    });
    if (!score) return finish('missed', 'deadline-missed');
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
        modelDispatch: 'none',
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
              pulseRatingAvailable: true,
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
    if (notice.status === 'kind-disabled') return pause();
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
          deliveryKey: leaveTripPushKey(published),
          purpose: 'leave-by',
          urgency: 'ambient',
          conversationId: notice.conversationId,
          savedMessageTarget: {
            kind: 'pulse-review',
            agentId,
            conversationId: notice.conversationId,
            messageId: notice.messageId,
          },
          text: LEAVE_TRIP_PUSH_TEXT,
        });
        const legs =
          result?.legs.filter(({ channel }) => channel !== 'dashboard' && channel !== 'sms') ?? [];
        if (legs.some(({ status }) => status === 'delivered')) {
          outcome = 'push-acknowledged';
        } else if (legs.some(({ status }) => status === 'unknown')) {
          outcome = 'push-unconfirmed';
        } else if (
          legs.some(
            ({ status, reason }) =>
              status === 'held' || (status === 'skipped' && isPingSuppression(reason)),
          )
        ) {
          outcome = 'push-held';
        } else if (legs.some(({ status }) => status === 'pending')) {
          outcome = 'push-pending';
        } else if (legs.some(({ status }) => status === 'failed')) {
          outcome = 'push-failed';
        } else {
          outcome = 'push-unconfirmed';
        }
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
