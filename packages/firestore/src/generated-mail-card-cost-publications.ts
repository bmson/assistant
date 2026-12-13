import {
  emailCardCompositionCostKey,
  type GeneratedMailCardCostPublication,
  generatedMailCardCompositionCost,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { recentMailCardCandidates, witnessedMailCard } from './generated-mail-card-dismissals.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

async function readCompositionCosts(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  generation: string | null,
  cardId: string,
  witness: NonNullable<Awaited<ReturnType<typeof witnessedMailCard>>>,
): Promise<GeneratedMailCardCostPublication> {
  const publication = {
    kind: 'generated-email-card',
    publicationKey: `generated-email-card:${witness.observerWorkId}`,
    cardId,
    taskId: null,
    messageId: null,
    cardKeys: [],
    canonicalPublication: true,
    taskDone: true,
    noModelDispatch: false,
    attempts: [],
    events: [],
  } satisfies GeneratedMailCardCostPublication;
  const unknown = { ...publication, costEvidenceUnavailable: true as const };
  const composition = generatedMailCardCompositionCost.safeParse(witness.emailCompositionCost);
  if (!composition.success) return unknown;
  const { operationId, reservationIds } = composition.data;
  const operationKey = emailCardCompositionCostKey(
    agentId,
    witness.observerWorkId,
    generation,
    operationId,
  );
  const reservations = await tx.getAll(
    ...reservationIds.map((id) => store.doc('costReservations', id)),
    {
      fieldMask: [
        'id',
        'status',
        'taskId',
        'source',
        'reservationKind',
        'attemptStartedAt',
        'attemptMetadata.operationKey',
        'attemptMetadata.role',
      ],
    },
  );
  const expected = new Set(reservationIds);
  const attempts: GeneratedMailCardCostPublication['attempts'] = [];
  for (const doc of reservations) {
    const row = decodeRecord<Records['costReservations'] | undefined>(doc.data());
    if (
      !row ||
      typeof row.id !== 'string' ||
      !expected.delete(row.id) ||
      documentKey(row.id) !== doc.id ||
      row.taskId !== null ||
      row.source !== 'model' ||
      (row.reservationKind !== undefined && row.reservationKind !== 'attempt') ||
      doc.get('attemptMetadata.role') !== 'rewrite' ||
      doc.get('attemptMetadata.operationKey') !== operationKey ||
      !(row.attemptStartedAt instanceof Date)
    )
      return unknown;
    attempts.push({
      id: row.id,
      status: row.status,
      attemptStartedAt: row.attemptStartedAt,
    });
  }
  if (expected.size > 0) return unknown;
  const events: GeneratedMailCardCostPublication['events'] = [];
  const settlements = await Promise.all(
    reservationIds.map((id) =>
      tx.get(
        store
          .collection('costEvents')
          .where('reservationId', '==', id)
          .select('id', 'taskId', 'reservationId', 'source', 'usd', 'evidence')
          .limit(2),
      ),
    ),
  );
  for (const [index, snapshot] of settlements.entries()) {
    if (snapshot.size > 1) return unknown;
    const doc = snapshot.docs[0];
    if (!doc) continue;
    const event = decodeRecord<Records['costEvents']>(doc.data());
    if (
      typeof event.id !== 'string' ||
      documentKey(event.id) !== doc.id ||
      event.taskId !== null ||
      event.reservationId !== reservationIds[index] ||
      event.source !== 'model'
    )
      return unknown;
    events.push(event);
  }
  return { ...publication, attempts, events };
}

/** Count the original saved card operation without relying on Chat fan-out or later edits. */
export async function firestoreGeneratedMailCardCostPublications(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<GeneratedMailCardCostPublication[]> {
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const candidates = await recentMailCardCandidates(
        tx,
        store,
        agentId,
        pulseDeliveryWindowStart(asOf),
        asOf,
      );
      if (!candidates) throw new Error('Generated email card cost read exceeded its bound');
      const rows = await Promise.all(
        candidates.map(async ({ id, card }) => {
          const witness = await witnessedMailCard(tx, store, agentId, generation, id, card);
          return witness ? readCompositionCosts(tx, store, agentId, generation, id, witness) : null;
        }),
      );
      return rows.filter((row) => row !== null);
    },
    { readOnly: true },
  );
}
