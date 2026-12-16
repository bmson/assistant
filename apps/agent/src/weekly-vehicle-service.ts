import { createHash } from 'node:crypto';
import {
  conversations,
  type Db,
  emailIngest,
  emailObserverSources,
  messages,
  proactiveMoments,
  signals,
} from '@assistant/db';
import {
  type InstallationStore,
  parseFirestoreVehicleCycles,
  readFirestoreVehicleSource,
} from '@assistant/firestore';
import {
  type WeeklyVehicleCandidate as Candidate,
  parseSignal,
  type VehicleServiceSignal,
  vehicleCycleCards,
  vehicleSourceMatches,
  weeklyVehicleCandidateLimit,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { and, eq, lte } from 'drizzle-orm';

export { vehicleServiceCard as serviceCard } from '@assistant/persistence';

type SqlRead = Pick<Db, 'select'>;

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
  return Boolean(source && vehicleSourceMatches(signal, ingest, source.body));
}

async function eligibleCandidates(
  records: unknown[],
  wanted: number,
  verify: (candidate: Candidate) => Promise<boolean>,
) {
  const events = records.map(parseSignal).filter((row) => row.kind === 'vehicle-service');
  const accepted: Candidate[] = [];
  for (const candidate of vehicleCycleCards(events)) {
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

// A failed optional read must abort this transaction before any notice is queued.
// The publisher can then repeat its normal selection in a fresh transaction.
export class VehicleActivityReadFailed extends Error {}

export async function firestoreVehicleCards(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  at: Date,
  wanted: number,
  includeActivity: boolean,
): Promise<{ cards: Candidate[]; produced?: number }> {
  const cards: Candidate[] = [];
  if (!wanted && !includeActivity) return { cards };
  const verify = async (candidate: Candidate) => {
    const prior = await tx.get(
      store.doc('proactiveMoments', vehicleMomentId(agentId, candidate.key)),
    );
    return (
      !prior.exists &&
      (
        await Promise.all(
          candidate.sources.map((source) => readFirestoreVehicleSource(store, tx, source)),
        )
      ).every(Boolean)
    );
  };
  try {
    const query = store
      .collection('signals')
      .where('agentId', '==', agentId)
      .where('kind', '==', 'vehicle-service')
      .where('at', '<=', at.toISOString());
    // Selection still needs the full history to rule out later revisions. When
    // there is no slot, the query is optional and must never scan without a bound.
    const rows = await tx.get(wanted ? query : query.limit(weeklyVehicleCandidateLimit + 1));
    const count = includeActivity && rows.size <= weeklyVehicleCandidateLimit;
    if (!wanted && !count) return { cards };
    const parsed = parseFirestoreVehicleCycles(rows.docs);
    if (!parsed) return { cards };
    const { candidates, incomplete } = parsed;
    let index = 0;
    while (cards.length < wanted && index < candidates.length) {
      const candidate = candidates[index++];
      if (candidate && (await verify(candidate))) cards.push(candidate);
    }
    if (!count || incomplete) return { cards };
    // Every cycle has disjoint source rows. The signal bound therefore also
    // bounds the number of extra source checks, even for missed appointments.
    let produced = cards.length;
    for (; index < candidates.length; index += 10) {
      const verified = await Promise.all(candidates.slice(index, index + 10).map(verify));
      produced += verified.filter(Boolean).length;
    }
    return { cards, produced };
  } catch (error) {
    if (cards.length >= wanted && includeActivity) throw new VehicleActivityReadFailed();
    throw error;
  }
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
