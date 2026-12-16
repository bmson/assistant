import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
} from './google-calendar-connection.js';
import {
  notificationDeliveryKey,
  notificationOutboxDeliveryKey,
  type SavedMessageNotificationTarget,
} from './notification-delivery.js';
import { hasPulseNoticeCard } from './pulse-deliveries.js';
import type { ActiveSavedPlace } from './saved-places.js';

export const LEAVE_TRIP_BUFFER_MS = 600_000;
export const LEAVE_TRIP_FRESH_MS = 120_000;
export const LEAVE_TRIP_TOLERANCE_MS = 60_000;

const providerId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((id) => id !== '.' && id !== '..' && id !== 'primary' && !id.startsWith('iphone:'));
const instant = z.string().datetime({ offset: true });

export function normalizeLeaveTripInstant(value?: string) {
  const parsed = instant.safeParse(value);
  return parsed.success ? new Date(parsed.data).toISOString() : null;
}
export const leaveTripZone = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  });

export const leaveTripOccurrenceRef = z.object({ calendarId: providerId, eventId: providerId });
const occurrence = leaveTripOccurrenceRef.extend({
  title: z.string().trim().min(1).max(160),
  start: instant,
  end: instant,
  originalStart: instant.nullable(),
  providerStart: instant.optional(),
  uid: z.string().min(1).max(1024).nullable(),
  location: z.string().trim().min(1).max(300),
  venueZone: leaveTripZone,
});

const place = z.object({ id: z.string().uuid(), revision: z.string().uuid() });
export const leaveTripSetup = leaveTripOccurrenceRef
  .extend({
    origin: place,
    destination: place,
    departureZone: leaveTripZone,
    destinationZone: leaveTripZone,
    approved: z.literal(true),
    expectedGrantId: z.string().uuid().nullable(),
    expectedConnectionId: z.string().uuid(),
    expectedSelectionRevision: z.string().uuid(),
    expectedStart: instant,
    expectedLocation: z.string().trim().min(1).max(300),
    expectedVenueZone: leaveTripZone,
  })
  .strict();

const plan = z.object({
  grantId: z.string().uuid(),
  connectionId: z.string().uuid(),
  subject: z.string().min(1).max(256),
  selectionRevision: z.string().uuid(),
  approvedAt: instant,
  occurrence,
  origin: place,
  destination: place,
  destinationAddressHash: z.string().regex(/^[a-f0-9]{64}$/),
  departureZone: leaveTripZone,
  destinationZone: leaveTripZone,
});

export const leaveTripRecord = z.object({
  agentId: z.string().min(1),
  revision: z.string().uuid(),
  plan,
  status: z.enum([
    'checking',
    'scheduled',
    'needs-review',
    'cancelled',
    'revoked',
    'missed',
    'held',
    'published',
  ]),
  nextWakeAt: instant.nullable(),
  leaveBy: instant.nullable(),
  durationSeconds: z.number().int().positive().nullable(),
  trafficCheckedAt: instant.nullable(),
  outcome: z.string().max(100).nullable(),
});
export type LeaveTripRecord = z.infer<typeof leaveTripRecord>;
export type LeaveTripPlan = z.infer<typeof plan>;
export type LeaveTripOccurrence = z.infer<typeof occurrence>;
export type LeaveTripOption = LeaveTripOccurrence & {
  connectionId: string;
  selectionRevision: string;
};
export type LeaveTripOccurrenceRef = z.infer<typeof leaveTripOccurrenceRef>;
export type LeaveTripRead = {
  connectionId: string;
  subject: string;
  selectionRevision: string;
  event: LeaveTripOccurrence | 'cancelled' | 'ineligible';
};
export type LeaveTripCalendarReader = (
  agentId: string,
  ref: LeaveTripOccurrenceRef,
  expected?: LeaveTripPlan,
) => Promise<LeaveTripRead | null>;

export type LeaveTripPhoneTarget = Pick<
  SavedMessageNotificationTarget,
  'conversationId' | 'messageId'
>;

export interface LeaveTripRepository {
  alertsEnabled(agentId: string): Promise<boolean>;
  deliveryRecord(
    agentId: string,
    deliveryKey: string,
    target: LeaveTripPhoneTarget,
  ): Promise<LeaveTripRecord | null>;
  read(agentId: string): Promise<{ record: LeaveTripRecord | null; generation: string | null }>;
  change(
    input: {
      record: LeaveTripRecord;
      generation: string | null;
      requireAuthority?: boolean;
    } & ({ expectedRevision: string | null } | { expectedGrantId: string | null }),
  ): Promise<boolean>;
}

export function isLeaveTripDetailPurpose(purpose: string) {
  return ['household', 'school', 'activity'].includes(purpose);
}

export function leaveTripCalendarCurrent(
  plan: LeaveTripPlan,
  state: GoogleCalendarConnectionState | null,
  agentId: string,
) {
  return (
    state?.ownerId === agentId &&
    state.connection?.id === plan.connectionId &&
    state.connection.account.subject === plan.subject &&
    state.connection.status === 'connected' &&
    state.connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) &&
    state.household?.revision === plan.selectionRevision &&
    state.household.choices.some(
      ({ id, purpose }) => id === plan.occurrence.calendarId && isLeaveTripDetailPurpose(purpose),
    )
  );
}

export function leaveTripAddressKey(value: string) {
  return value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[,\s]+/g, ' ');
}

export function leaveTripPlaces(
  plan: Omit<LeaveTripPlan, 'destinationAddressHash'>,
  places: readonly ActiveSavedPlace[],
) {
  const origin = places.find(
    ({ id, revision }) => id === plan.origin.id && revision === plan.origin.revision,
  );
  const label = leaveTripAddressKey(plan.occurrence.location);
  const matches = places.filter(({ details }) =>
    [details.label, details.address].some((value) => leaveTripAddressKey(value) === label),
  );
  const destination = matches.length === 1 ? matches[0] : undefined;
  if (
    !origin ||
    !destination ||
    destination.id !== plan.destination.id ||
    destination.revision !== plan.destination.revision ||
    leaveTripAddressKey(origin.details.address) === leaveTripAddressKey(destination.details.address)
  )
    return null;
  return { origin, destination };
}

export type FixedLeaveLead = {
  calendarId?: string;
  eventId?: string;
  iCalUID?: string;
  start: string;
  end: string;
  originalStartTime?: string;
};

export function leaveTripSupersedesFixedLead(record: LeaveTripRecord): boolean {
  return (
    (record.status === 'checking' || record.status === 'scheduled') &&
    record.outcome !== 'traffic-unavailable'
  );
}

export function isLeaveTripOccurrence(plan: LeaveTripPlan, event: FixedLeaveLead) {
  const expected = plan.occurrence;
  if (event.calendarId === expected.calendarId && event.eventId === expected.eventId) return true;
  if (!expected.uid || expected.uid !== event.iCalUID) return false;
  return expected.originalStart
    ? !!event.originalStartTime &&
        Date.parse(event.originalStartTime) === Date.parse(expected.originalStart)
    : !event.originalStartTime &&
        Date.parse(event.start) === Date.parse(expected.start) &&
        Date.parse(event.end) === Date.parse(expected.end);
}

export function leaveTripAddressHash(address: string) {
  return createHash('sha256').update(leaveTripAddressKey(address)).digest('hex');
}

/** Common route-independent prefix used to suppress fixed leads even after a trip is replaced. */
export function leaveTripMomentPrefix(agentId: string, event: FixedLeaveLead) {
  const start = normalizeLeaveTripInstant(event.start);
  const original = normalizeLeaveTripInstant(event.originalStartTime);
  const uid = event.iCalUID?.trim();
  const identity = uid
    ? ['uid', uid, original]
    : ['provider', event.calendarId, event.eventId, original];
  if (!start || (!uid && (!event.calendarId || !event.eventId))) return null;
  return `leave-by:${createHash('sha256')
    .update(JSON.stringify([agentId, identity, start]))
    .digest('hex')}:`;
}

export function leaveTripMomentKey(agentId: string, plan: LeaveTripPlan) {
  const event = plan.occurrence;
  const prefix = leaveTripMomentPrefix(agentId, {
    ...event,
    iCalUID: event.uid ?? undefined,
    originalStartTime: event.originalStart ?? undefined,
  });
  if (!prefix) throw new Error('Invalid leave trip occurrence');
  return prefix + plan.destinationAddressHash;
}

export const LEAVE_TRIP_PUSH_TEXT = 'It’s time to leave. Open Assistant for your trip details.';

export function leaveTripPushKey(record: Pick<LeaveTripRecord, 'agentId' | 'plan' | 'leaveBy'>) {
  if (!record.leaveBy) throw new Error('Leave trip push requires a saved deadline');
  return notificationDeliveryKey(
    'leave-by-push',
    leaveTripMomentKey(record.agentId, record.plan),
    record.plan.grantId,
    record.leaveBy,
  );
}

export const LEAVE_TRIP_PHONE_PUBLICATION_PART = 'data-leave-trip-phone-publication';
const leaveTripPhonePublication = z.strictObject({
  type: z.literal(LEAVE_TRIP_PHONE_PUBLICATION_PART),
  data: z.strictObject({
    version: z.literal(1),
    deliveryKey: z.string().regex(/^outbox:[a-f0-9]{64}$/u),
  }),
});

export function leaveTripPhonePublicationWitness(
  published: Pick<LeaveTripRecord, 'agentId' | 'plan' | 'leaveBy'>,
): z.infer<typeof leaveTripPhonePublication> {
  return {
    type: LEAVE_TRIP_PHONE_PUBLICATION_PART,
    data: {
      version: 1,
      deliveryKey: notificationOutboxDeliveryKey(published.agentId, leaveTripPushKey(published)),
    },
  };
}

/** A legacy or ambiguous publication has no recoverable phone lookup key. */
export function savedLeaveTripPhoneDeliveryKey(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null;
  const witnesses = parts.filter((part) => part?.type === LEAVE_TRIP_PHONE_PUBLICATION_PART);
  if (witnesses.length !== 1) return null;
  const parsed = leaveTripPhonePublication.safeParse(witnesses[0]);
  return parsed.success ? parsed.data.data.deliveryKey : null;
}

export function matchesLeaveTripPhonePublication(
  momentKey: string,
  parts: unknown,
  deliveryKey: string,
): boolean {
  return (
    savedLeaveTripPhoneDeliveryKey(parts) === deliveryKey && hasPulseNoticeCard(parts, momentKey)
  );
}

export function matchesLeaveTripPush(
  record: LeaveTripRecord | null,
  deliveryKey: string,
): record is LeaveTripRecord & { leaveBy: string } {
  return (
    record?.status === 'published' &&
    !!record.leaveBy &&
    notificationOutboxDeliveryKey(record.agentId, leaveTripPushKey(record)) === deliveryKey
  );
}

// Installation-local Activity evidence contains only opaque moment keys and decisions.
export const leaveTripActivityLimit = 256;
export const leaveTripActivity = z.strictObject({
  generation: z.string().min(1).nullable(),
  truncatedThroughMs: z.number().int().nonnegative().nullable(),
  entries: z
    .array(
      z.strictObject({
        momentKey: z.string().regex(/^leave-by:[a-f0-9]{64}:[a-f0-9]{64}$/u),
        recordedAtMs: z.number().int().nonnegative(),
        disposition: z.enum(['saved', 'kind-disabled', 'daily-cap', 'min-gap']),
      }),
    )
    .max(leaveTripActivityLimit)
    .refine(
      (entries) => new Set(entries.map(({ momentKey }) => momentKey)).size === entries.length,
    ),
});
export type LeaveTripActivityEntry = z.infer<typeof leaveTripActivity>['entries'][number];

export type LeaveTripAdmission = {
  /** Evidence about composing this alert only, independent of the route provider. */
  modelDispatch?: 'none';
  revision: string;
  leaveBy: string;
  sampledAt: string;
  durationSeconds: number;
  fixedLeadKeys: readonly string[];
};

export function leaveTripAdmissionCurrent(
  current: LeaveTripRecord | null,
  source: LeaveTripAdmission,
  key: string,
  now: Date,
): current is LeaveTripRecord {
  if (
    !current ||
    current.revision !== source.revision ||
    current.nextWakeAt === null ||
    !['checking', 'scheduled'].includes(current.status) ||
    key !== leaveTripMomentKey(current.agentId, current.plan)
  )
    return false;
  const due = Date.parse(source.leaveBy);
  const age = +now - Date.parse(source.sampledAt);
  return (
    Number.isSafeInteger(source.durationSeconds) &&
    source.durationSeconds > 0 &&
    age >= 0 &&
    age < LEAVE_TRIP_FRESH_MS &&
    due ===
      Date.parse(current.plan.occurrence.start) -
        source.durationSeconds * 1000 -
        LEAVE_TRIP_BUFFER_MS &&
    +now >= due &&
    +now < due + LEAVE_TRIP_TOLERANCE_MS
  );
}

export function publishedLeaveTrip(
  current: LeaveTripRecord,
  source: LeaveTripAdmission,
  revision: string,
): LeaveTripRecord {
  return {
    ...current,
    revision,
    status: 'published',
    nextWakeAt: null,
    leaveBy: source.leaveBy,
    durationSeconds: source.durationSeconds,
    trafficCheckedAt: source.sampledAt,
    outcome: 'push-unconfirmed',
  };
}
