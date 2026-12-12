import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  conversations,
  type Db,
  emailIngest,
  emailObserverSources,
  messages,
  proactiveMoments,
  signals,
} from '@assistant/db';
import { decodeRecord, type InstallationStore } from '@assistant/firestore';
import {
  emailIngestReadable,
  parseSignal,
  type Records,
  type VehicleServiceSignal,
  vehicleServiceFromMail,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { and, eq, lte } from 'drizzle-orm';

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

function cycleCards(rows: VehicleServiceSignal[]) {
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

type Candidate = ReturnType<typeof cycleCards>[number];
type Source = Records['emailIngest'];
type SqlRead = Pick<Db, 'select'>;

function sourceMatches(signal: VehicleServiceSignal, ingest: Source, body: string) {
  return (
    ingest.admittedSourceId === signal.sourceRefs[0].id &&
    emailIngestReadable(ingest) &&
    isDeepStrictEqual(vehicleServiceFromMail(ingest, body, signal.sourceRefs[0].id), signal)
  );
}

async function readSqlSource(tx: SqlRead, signal: VehicleServiceSignal) {
  const sourceId = signal.sourceRefs[0].id;
  const agentId = signal.agentId;
  const rows = await tx
    .select()
    .from(emailIngest)
    .where(and(eq(emailIngest.agentId, agentId), eq(emailIngest.admittedSourceId, sourceId)))
    .limit(2)
    .for('share');
  const ingest = rows.length === 1 ? rows[0] : undefined;
  if (!ingest) return false;
  const [source] =
    ingest.admittedSourceKind === 'message'
      ? await tx
          .select({ body: messages.text })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(
            and(
              eq(messages.id, sourceId),
              eq(messages.channelMessageId, ingest.channelMessageId),
              eq(conversations.agentId, agentId),
            ),
          )
          .for('share')
      : ingest.admittedSourceKind === 'automated_source'
        ? await tx
            .select({ body: emailObserverSources.body })
            .from(emailObserverSources)
            .where(
              and(
                eq(emailObserverSources.id, sourceId),
                eq(emailObserverSources.agentId, agentId),
                eq(emailObserverSources.channelMessageId, ingest.channelMessageId),
              ),
            )
            .for('share')
        : [];
  return Boolean(source && sourceMatches(signal, ingest, source.body));
}

async function readFirestoreSource(
  store: InstallationStore,
  tx: Transaction,
  signal: VehicleServiceSignal,
) {
  const sourceId = signal.sourceRefs[0].id;
  const rows = await tx.get(
    store
      .collection('emailIngest')
      .where('agentId', '==', signal.agentId)
      .where('admittedSourceId', '==', sourceId)
      .limit(2),
  );
  const row = rows.size === 1 ? rows.docs[0] : undefined;
  if (!row) return false;
  const ingest = decodeRecord<Source>(row.data());
  const kind = ingest.admittedSourceKind;
  if (kind !== 'message' && kind !== 'automated_source') return false;
  const source = await tx.get(
    store.doc(kind === 'message' ? 'messages' : 'emailObserverSources', sourceId),
  );
  if (!source.exists || source.get('channelMessageId') !== ingest.channelMessageId) return false;
  const conversationId = source.get('conversationId');
  const owner =
    kind === 'message'
      ? typeof conversationId === 'string' &&
        (await tx.get(store.doc('conversations', conversationId))).get('agentId')
      : source.get('agentId');
  const body = source.get(kind === 'message' ? 'text' : 'body');
  return (
    owner === signal.agentId && typeof body === 'string' && sourceMatches(signal, ingest, body)
  );
}

async function eligibleCandidates(
  records: unknown[],
  wanted: number,
  verify: (candidate: Candidate) => Promise<boolean>,
) {
  const events = records.map(parseSignal).filter((row) => row.kind === 'vehicle-service');
  const accepted: Candidate[] = [];
  for (const candidate of cycleCards(events)) {
    if (accepted.length >= wanted) break;
    if (await verify(candidate)) accepted.push(candidate);
  }
  return accepted;
}

export async function sqlVehicleCards(tx: SqlRead, agentId: string, at: Date, wanted: number) {
  if (wanted <= 0) return [];
  const rows = await tx
    .select({ record: signals.record })
    .from(signals)
    .where(
      and(
        eq(signals.agentId, agentId),
        eq(signals.kind, 'vehicle-service'),
        lte(signals.at, at.toISOString()),
      ),
    );
  return eligibleCandidates(
    rows.map(({ record }) => record),
    wanted,
    async (candidate) => {
      const [prior] = await tx
        .select({ id: proactiveMoments.id })
        .from(proactiveMoments)
        .where(
          and(eq(proactiveMoments.agentId, agentId), eq(proactiveMoments.momentKey, candidate.key)),
        );
      return (
        !prior &&
        (await Promise.all(candidate.sources.map((source) => readSqlSource(tx, source)))).every(
          Boolean,
        )
      );
    },
  );
}

export function vehicleMomentId(agentId: string, key: string) {
  return `pulse-moment:${createHash('sha256')
    .update(JSON.stringify([agentId, key]))
    .digest('hex')}`;
}

export async function firestoreVehicleCards(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  at: Date,
  wanted: number,
) {
  if (wanted <= 0) return [];
  const rows = await tx.get(
    store
      .collection('signals')
      .where('agentId', '==', agentId)
      .where('kind', '==', 'vehicle-service')
      .where('at', '<=', at.toISOString()),
  );
  return eligibleCandidates(
    rows.docs.map((doc) => decodeRecord(doc.data())),
    wanted,
    async (candidate) => {
      const prior = await tx.get(
        store.doc('proactiveMoments', vehicleMomentId(agentId, candidate.key)),
      );
      return (
        !prior.exists &&
        (
          await Promise.all(
            candidate.sources.map((source) => readFirestoreSource(store, tx, source)),
          )
        ).every(Boolean)
      );
    },
  );
}

export function serviceCard(candidate: Candidate) {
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

export function vehicleMoment(agentId: string, candidate: Candidate, deliveredAt: Date) {
  return {
    agentId,
    kind: 'vehicle-service',
    momentKey: candidate.key,
    summary: 'Vehicle maintenance due',
    pinged: false,
    deliveredAt,
  };
}
