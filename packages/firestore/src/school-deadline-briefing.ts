import {
  collectSchoolDeadlineEvidence,
  deliveryDayKey,
  finishSchoolDeadlineLookup,
  hasSchoolFormDeadline,
  parseSignal,
  type Records,
  SCHOOL_DEADLINE_DAY_LIMIT,
  SCHOOL_DEADLINE_MAIL_LIMIT,
  SCHOOL_DEADLINE_THREAD_LIMIT,
  type SchoolDeadlineSignal,
} from '@assistant/persistence';
import type {
  DocumentReference,
  DocumentSnapshot,
  Query,
  Transaction,
} from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreSchoolDeadlines(
  store: InstallationStore,
  owner: string,
  cutoffDate: string,
  now: Date,
  recentSince?: Date,
  tx?: Transaction,
) {
  const empty = () => collectSchoolDeadlineEvidence([], owner);
  const readQuery = (query: Query) => (tx ? tx.get(query) : query.get());
  const readDocs = (refs: DocumentReference[]) =>
    !refs.length ? [] : tx ? tx.getAll(...refs) : store.db.getAll(...refs);
  const projection = await readQuery(
    store
      .collection('signals')
      .where('agentId', '==', owner)
      .where('kind', 'in', ['school-form-deadline', 'legacy-school-form-deadline'])
      .where('at', '==', deliveryDayKey(cutoffDate))
      .orderBy('at')
      .limit(2 * SCHOOL_DEADLINE_DAY_LIMIT + 1),
  );
  if (projection.size > 2 * SCHOOL_DEADLINE_DAY_LIMIT) return empty();
  const markers = projection.docs.flatMap((doc) => {
    const signal = parseSignal(decodeRecord(doc.data()));
    return documentKey(signal.id) === doc.id &&
      (signal.kind === 'school-form-deadline' || signal.kind === 'legacy-school-form-deadline') &&
      signal.agentId === owner &&
      signal.cutoffDate === cutoffDate &&
      signal.validFrom <= now.toISOString()
      ? [signal]
      : [];
  });
  if (new Set(markers.map(({ ingestId }) => ingestId)).size > SCHOOL_DEADLINE_DAY_LIMIT)
    return empty();
  const admitted = new Map(
    markers.flatMap((signal) =>
      signal.kind === 'school-form-deadline' ? [[signal.ingestId, signal] as const] : [],
    ),
  );
  const ownerMail = store.collection('emailIngest').where('agentId', '==', owner);
  const [indexed, recent] = await Promise.all([
    readDocs(
      [...new Set(markers.map(({ ingestId }) => ingestId))].map((id) =>
        store.doc('emailIngest', id),
      ),
    ),
    recentSince
      ? readQuery(
          ownerMail
            .where('createdAt', '>=', recentSince)
            .orderBy('createdAt', 'desc')
            .limit(SCHOOL_DEADLINE_MAIL_LIMIT + 1),
        )
      : null,
  ]);
  if (recent && recent.size > SCHOOL_DEADLINE_MAIL_LIMIT) return empty();
  const roots = [
    ...(recent?.docs
      .flatMap((doc) => readSchoolDeadlineMail(doc, owner))
      .filter((row) => hasSchoolFormDeadline(row.dates)) ?? []),
    ...indexed
      .flatMap((doc) => readSchoolDeadlineMail(doc, owner))
      .filter((row) =>
        markers.some(
          (s) =>
            s.ingestId === row.id &&
            s.sourceRefs[0].id === row.admittedSourceId &&
            Array.isArray(row.dates) &&
            row.dates.some((date) => hasSchoolFormDeadline([date]) && date.iso === cutoffDate),
        ),
      ),
  ];
  return readFirestoreSchoolDeadlineEvidence(store, owner, roots, now, tx, admitted);
}

export function readSchoolDeadlineMail(doc: DocumentSnapshot, owner: string) {
  if (
    !doc.exists ||
    doc.get('agentId') !== owner ||
    typeof doc.get('id') !== 'string' ||
    documentKey(doc.get('id')) !== doc.id
  )
    return [];
  return [decodeRecord<Records['emailIngest']>(doc.data())];
}

export async function readFirestoreSchoolDeadlineEvidence(
  store: InstallationStore,
  owner: string,
  roots: readonly Records['emailIngest'][],
  now: Date,
  tx?: Transaction,
  admitted?: ReadonlyMap<string, SchoolDeadlineSignal>,
) {
  const ownerMail = store.collection('emailIngest').where('agentId', '==', owner);
  const readQuery = (query: Query) => (tx ? tx.get(query) : query.get());
  const readDocs = (refs: DocumentReference[]) =>
    !refs.length ? [] : tx ? tx.getAll(...refs) : store.db.getAll(...refs);
  const keys = [
    ...new Set(roots.flatMap((row) => (row.providerThreadId ? [row.providerThreadId] : []))),
  ];
  if (keys.length > SCHOOL_DEADLINE_DAY_LIMIT) return collectSchoolDeadlineEvidence([], owner);
  const threads = new Map(
    await Promise.all(
      keys.map(async (key) => {
        const page = await readQuery(
          ownerMail.where('providerThreadId', '==', key).limit(SCHOOL_DEADLINE_THREAD_LIMIT + 1),
        );
        return [
          key,
          page.size > SCHOOL_DEADLINE_THREAD_LIMIT
            ? null
            : page.docs.flatMap((doc) => readSchoolDeadlineMail(doc, owner)),
        ] as const;
      }),
    ),
  );
  const typed = [
    ...new Map(
      [
        ...roots,
        ...[...threads.values()].flatMap(
          (rows) => rows?.filter((row) => hasSchoolFormDeadline(row.dates)) ?? [],
        ),
      ].map((row) => [row.id, row]),
    ).values(),
  ];
  const sources = await Promise.all(
    typed.map(async (row) => {
      if (!row.admittedSourceId || !row.conversationId) return { row, message: undefined };
      const [source, conversation] = await readDocs([
        store.doc('messages', row.admittedSourceId),
        store.doc('conversations', row.conversationId),
      ]);
      const message =
        source?.exists &&
        conversation?.get('agentId') === owner &&
        conversation.get('id') === row.conversationId
          ? decodeRecord<Records['messages']>(source.data())
          : undefined;
      return { row, message };
    }),
  );
  return finishSchoolDeadlineLookup(
    collectSchoolDeadlineEvidence(sources, owner, admitted),
    threads,
    now,
  );
}
