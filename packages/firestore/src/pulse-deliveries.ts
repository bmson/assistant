import {
  type CommitmentClosureCostPublication,
  commitmentClosedKind,
  curiosityMessageId,
  curiosityPublication,
  GOOGLE_CALENDAR_RECONNECT_NOTICE,
  hasCalendarConflictNotice,
  hasEveningCommitmentCheck,
  hasPulseNoticeCard,
  hasRenewalDigestNotice,
  isCombinedEveningRatingMessageId,
  isCommitmentClosedGroup,
  isEveningSchoolDeadlineKey,
  isPulseRatingCard,
  isPulseRatingKind,
  isReasonedCalendarPulseKind,
  isTextOnlyProactiveNotice,
  isWeeklyLogisticsKind,
  matchesCommitmentClosedReceipt,
  momentReceiptId,
  publishedPulseNoticeId,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type ReadSavedPulseDeliveryClaims,
  type Records,
  readDeliveryNoticeCard,
  scheduledRatingCards,
  schoolBreakCoverageKeys,
  schoolBreakCoverageKind,
  schoolCareDeliveryReceiptName,
  shipmentDeliveryKind,
  shipmentNoticeKeys,
  vehicleServiceKind,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  type CalendarReconnectDecision,
  isHealthOccurrence,
} from './calendar-reconnect-activity.js';
import { distinctDueCommitmentClaims } from './ordinary-morning-commitments.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import {
  eveningSchoolDeadlineKeys,
  hasMorningBriefingMessageKey,
  hasMorningDeliveryCandidates,
  matchesEncodedBriefingMomentId,
  matchesEveningSchoolReceipt,
  type RankedMorningStack,
  rankedMorningStack,
  readRankedMorningDeliveryClaims,
} from './ranked-morning-deliveries.js';
import {
  hasWeeklySchoolPublicationRows,
  savedSchoolPublicationClaims,
} from './school-lead-ratings.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

// Briefing cards have no separate message reference on historical claims.
const shipmentMessageReadLimit = 2_000;

async function savedBriefingCandidates(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  start: Date,
  asOf: Date,
  scope: 'all' | 'ranked' | 'costs' = 'all',
) {
  const notices = await tx.get(
    store
      .collection('messages')
      .where('createdAt', '>=', start)
      .where('createdAt', '<', asOf)
      .select(
        'id',
        'conversationId',
        'role',
        'origin',
        'hiddenAt',
        'parts',
        'taskId',
        'channelMessageId',
        'createdAt',
      )
      .limit(shipmentMessageReadLimit + 1),
  );
  if (notices.size > shipmentMessageReadLimit)
    throw new Error('Shipment notice read exceeded its bound');

  const keysByChat = new Map<string, Set<string>>();
  const calendarReconnect: ReconnectCandidate[] = [];

  const ranked: { message: Records['messages']; stack: RankedMorningStack }[] = [];
  const schoolBreaks: { message: Records['messages']; gapKeys: string[] }[] = [];
  const schoolPublications: {
    message: Records['messages'];
    cards: ReturnType<typeof scheduledRatingCards>;
  }[] = [];
  for (const document of notices.docs) {
    const row = decodeRecord<Records['messages']>(document.data());
    if (
      row.role !== 'assistant' ||
      row.origin !== 'assistant' ||
      row.hiddenAt ||
      typeof row.id !== 'string' ||
      document.id !== documentKey(row.id) ||
      !row.conversationId
    )
      continue;
    const stack = rankedMorningStack(row);
    if (stack && hasMorningDeliveryCandidates(stack)) ranked.push({ message: row, stack });
    if (scope === 'ranked') continue;
    const gapKeys = schoolBreakCoverageKeys(row.parts);
    if (gapKeys.length) schoolBreaks.push({ message: row, gapKeys });
    if (row.taskId && Array.isArray(row.parts)) {
      const cards = scheduledRatingCards('school-care-lead', row.parts, row.taskId).filter(
        ({ kind, available }) => kind === 'school-day-change' && available,
      );
      if (cards.length || (scope === 'all' && hasWeeklySchoolPublicationRows(row.parts)))
        schoolPublications.push({ message: row, cards });
    }
    const reconnect = calendarReconnectCandidate(agentId, row);
    if (reconnect) calendarReconnect.push(reconnect);
    if (scope !== 'all') continue;
    const keys = shipmentNoticeKeys(row.parts);
    if (keys.length) {
      const chatKeys = keysByChat.get(row.conversationId) ?? new Set<string>();
      for (const key of keys) chatKeys.add(key);
      keysByChat.set(row.conversationId, chatKeys);
    }
  }

  const keys = new Set<string>();
  const chatIds = new Set([
    ...keysByChat.keys(),
    ...ranked.map(({ message }) => message.conversationId),
    ...schoolBreaks.map(({ message }) => message.conversationId),
    ...schoolPublications.map(({ message }) => message.conversationId),
  ]);
  const chats = chatIds.size
    ? await tx.getAll(...[...chatIds].map((id) => store.doc('conversations', id)))
    : [];
  const owned = new Set<string>();
  for (const chat of chats) {
    const id = chat.get('id');
    if (
      typeof id !== 'string' ||
      chat.id !== documentKey(id) ||
      chat.get('agentId') !== agentId ||
      chat.get('channel') !== 'chat'
    )
      continue;
    owned.add(id);
    for (const key of keysByChat.get(id) ?? []) keys.add(key);
  }
  if (keys.size > pulseDeliveryReadLimit)
    throw new Error('Shipment delivery read exceeded its bound');
  return {
    calendarReconnect,
    shipments: keys,
    ranked: ranked.filter(({ message }) => owned.has(message.conversationId)),
    gaps: schoolBreaks
      .filter(
        ({ message }) => owned.has(message.conversationId) && message.createdAt instanceof Date,
      )
      .flatMap(({ message, gapKeys }) => gapKeys.map((key) => ({ message, key }))),
    ownedPublications: schoolPublications.filter(({ message }) =>
      owned.has(message.conversationId),
    ),
  };
}

type BriefingCandidates = Awaited<ReturnType<typeof savedBriefingCandidates>>;

export function calendarReconnectCandidate(
  agentId: string,
  row: Records['messages'],
): ReconnectCandidate | undefined {
  const reconnectPrefix = `calendar-reconnect:${agentId}:`;
  if (
    row.role === 'assistant' &&
    row.origin === 'assistant' &&
    typeof row.id === 'string' &&
    row.conversationId &&
    row.hiddenAt === null &&
    typeof row.channelMessageId === 'string' &&
    row.channelMessageId.startsWith(reconnectPrefix) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
      row.channelMessageId.slice(reconnectPrefix.length),
    ) &&
    typeof row.taskId === 'string' &&
    row.taskId &&
    row.taskId.length <= 128 &&
    Array.isArray(row.parts) &&
    row.parts.length === 1 &&
    row.parts[0]?.type === 'text' &&
    row.parts[0].text === GOOGLE_CALENDAR_RECONNECT_NOTICE
  )
    return {
      id: row.id,
      createdAt: row.createdAt,
      conversationId: row.conversationId,
      channelMessageId: row.channelMessageId,
      taskId: row.taskId,
    };
  return undefined;
}

export type ReconnectCandidate = {
  createdAt: Date;
  id: string;
  conversationId: string;
  channelMessageId: string;
  taskId: string;
};

// The health job uses an idempotent Notifications append, without a Pulse moment.
// Resolve each channel pointer once, even if the bounded scan also found copies.
async function verifiedReconnectNotices(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  candidates: ReconnectCandidate[],
) {
  if (!candidates.length) return [];
  const marker = await tx.get(store.doc('notificationConversations', agentId));
  const conversationId = marker.get('conversationId');
  if (
    marker.get('agentId') !== agentId ||
    typeof conversationId !== 'string' ||
    !conversationId ||
    conversationId.length > 128
  )
    return [];
  const notices = candidates.filter((row) => row.conversationId === conversationId);
  if (!notices.length) return [];
  const conversation = await tx.get(store.doc('conversations', conversationId));
  if (
    conversation.get('id') !== conversationId ||
    conversation.get('agentId') !== agentId ||
    conversation.get('channel') !== 'chat' ||
    conversation.get('archived') === true ||
    conversation.get('archivedAt') != null ||
    conversation.get('title') !== 'Notifications' ||
    conversation.get('isPrimary') !== false
  )
    return [];

  const channels = new Set(notices.map((row) => row.channelMessageId));
  // Budget the marker and chat, then at most one pointer, text and task per connection.
  if (2 + 3 * channels.size > pulseDeliveryReadLimit)
    throw new Error('Calendar reconnect delivery read exceeded its bound');
  const pointers = await tx.getAll(
    ...Array.from(channels, (key) => store.doc('messageChannelIds', key)),
    { fieldMask: ['conversationId', 'messageId'] },
  );
  const byChannel = new Map(pointers.map((pointer) => [pointer.id, pointer]));
  const originals = notices.filter(({ channelMessageId, id }) => {
    const pointer = byChannel.get(documentKey(channelMessageId));
    return pointer?.get('conversationId') === conversationId && pointer.get('messageId') === id;
  });
  if (!originals.length) return [];
  // Do not add full message text to the shared scan or fetch unrelated task payloads.
  const taskIds = new Set(originals.map((row) => row.taskId));
  const [messages, tasks] = await Promise.all([
    tx.getAll(...originals.map(({ id }) => store.doc('messages', id)), { fieldMask: ['text'] }),
    tx.getAll(...Array.from(taskIds, (id) => store.doc('tasks', id)), {
      fieldMask: [
        'id',
        'agentId',
        'type',
        'trust',
        'parentTaskId',
        'conversationId',
        'externalEventId',
        'trigger.source',
        'trigger.agentId',
        'trigger.externalEventId',
        'trigger.payload.job',
        'trigger.payload.schedule',
        'trigger.payload.scheduleId',
        'trigger.payload.occurrenceId',
        'status',
        'calendarReconnectActivity',
      ],
    }),
  ]);
  const verified = new Set(
    messages
      .filter((row) => row.get('text') === GOOGLE_CALENDAR_RECONNECT_NOTICE)
      .map((row) => row.id),
  );
  const byTask = new Map(tasks.map((row) => [row.id, row]));
  return originals.flatMap(({ channelMessageId, taskId, id, createdAt }) => {
    const raw = byTask.get(documentKey(taskId))?.data();
    const task =
      raw &&
      decodeRecord<Records['tasks'] & { calendarReconnectActivity?: CalendarReconnectDecision }>(
        raw,
      );
    if (!verified.has(documentKey(id)) || !task || !isHealthOccurrence(task, agentId, taskId))
      return [];
    return [
      {
        id,
        createdAt,
        task,
        claim: {
          kind: 'calendar-reconnect',
          momentKey: momentReceiptId(agentId, channelMessageId),
          hasSavedNotice: true,
        },
      },
    ];
  });
}

async function savedCalendarReconnectClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  candidates: ReconnectCandidate[],
) {
  return (await verifiedReconnectNotices(tx, store, agentId, candidates)).map(({ claim }) => claim);
}

export async function verifiedCalendarReconnectPublications(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  candidates: ReconnectCandidate[],
) {
  if (!candidates.length) return [];
  const generation = privacyErasureGeneration(
    await tx.get(store.doc('privacyErasureJobs', agentId)),
    agentId,
  );
  const notices = await verifiedReconnectNotices(tx, store, agentId, candidates);
  return notices.flatMap(({ id, createdAt, task, claim }) => {
    const decision = task.calendarReconnectActivity;
    const proof = decision?.publication;
    if (
      !decision ||
      !proof ||
      task.status !== 'done' ||
      decision.outcome !== 'saved' ||
      decision.generation !== generation ||
      decision.taskId !== task.id ||
      decision.key !== claim.momentKey ||
      !(decision.recordedAt instanceof Date) ||
      !(createdAt instanceof Date) ||
      +decision.recordedAt !== +createdAt ||
      proof.messageId !== id ||
      proof.occurrenceId !== task.externalEventId ||
      proof.modelDispatch !== 'none-v1'
    )
      return [];
    return [
      {
        kind: 'calendar-reconnect' as const,
        taskId: task.id,
        messageId: id,
        publicationKey: claim.momentKey,
        canonicalPublication: true,
        taskDone: true,
        cardKeys: [],
        noModelDispatch: true,
      },
    ];
  });
}

async function savedRankedClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  { ranked }: BriefingCandidates,
) {
  const groups = await Promise.all(
    ranked.map(({ message, stack }) =>
      readRankedMorningDeliveryClaims(tx, store, agentId, message, stack),
    ),
  );
  return distinctDueCommitmentClaims(groups.flat());
}

async function savedSchoolClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  { gaps, ownedPublications }: BriefingCandidates,
) {
  if (gaps.length > pulseDeliveryReadLimit)
    throw new Error('School-break delivery read exceeded its bound');
  const receiptNames = new Set(gaps.map(({ key }) => schoolCareDeliveryReceiptName(agentId, key)));
  const receipts = receiptNames.size
    ? await tx.getAll(...[...receiptNames].map((name) => store.doc('maintenanceCursors', name)))
    : [];
  const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
  const schoolBreakClaims = gaps.flatMap(({ message, key }) => {
    const name = schoolCareDeliveryReceiptName(agentId, key);
    const snapshot = byId.get(documentKey(name));
    const receipt = decodeRecord<Records['maintenanceCursors'] | undefined>(snapshot?.data());
    return receipt?.name === name &&
      receipt.cursor === message.id &&
      receipt.updatedAt instanceof Date &&
      receipt.updatedAt.getTime() === message.createdAt.getTime()
      ? [
          {
            momentKey: `${schoolBreakCoverageKind}:${key}`,
            kind: schoolBreakCoverageKind,
            hasSavedNotice: true,
          },
        ]
      : [];
  });
  if (
    ownedPublications.reduce((n, { cards }) => n + (cards.length || 7), 0) > pulseDeliveryReadLimit
  )
    throw new Error('School publication delivery read exceeded its bound');
  const schoolPublicationClaims = (
    await Promise.all(
      ownedPublications.map(({ message, cards }) =>
        savedSchoolPublicationClaims(tx, store, agentId, message, cards),
      ),
    )
  ).flat();
  return [...schoolBreakClaims, ...schoolPublicationClaims];
}

export async function savedOwnedChatNotice(
  tx: Transaction,
  store: InstallationStore,
  id: string,
  agentId: string,
) {
  const notice = await tx.get(store.doc('messages', id));
  if (!notice.exists) return null;
  const row = decodeRecord<Records['messages']>(notice.data());
  if (
    row.id !== id ||
    row.role !== 'assistant' ||
    row.origin !== 'assistant' ||
    row.hiddenAt ||
    !row.conversationId ||
    !(row.createdAt instanceof Date)
  )
    return null;

  const chat = await tx.get(store.doc('conversations', row.conversationId));
  return chat.get('id') === row.conversationId &&
    chat.get('agentId') === agentId &&
    chat.get('channel') === 'chat'
    ? row
    : null;
}

// Native Pulse writes both identities atomically, including on releases before
// card ratings. A conflicting explicit reference must never redirect the lookup.
export async function savedDirectPulseNotice(
  tx: Transaction,
  store: InstallationStore,
  moment: Records['proactiveMoments'],
  documentId: string,
) {
  const { agentId, momentKey } = moment;
  if (
    moment.id !== proactiveMomentDocumentId(agentId, momentKey) ||
    documentId !== documentKey(moment.id)
  )
    return null;
  const id = pulseNoticeMessageId(agentId, momentKey);
  if (moment.messageId !== undefined && moment.messageId !== id) return null;
  const notice = await savedOwnedChatNotice(tx, store, id, agentId);
  return notice?.createdAt.getTime() === moment.deliveredAt.getTime() ? notice : null;
}

async function readCommitmentClosureEvidence(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  start: Date,
  asOf: Date,
) {
  // An installation-scoped timestamp query uses the existing single-field index.
  const receipts = await tx.get(
    store
      .collection('commitmentDigestMentions')
      .where('deliveredAt', '>=', start)
      .where('deliveredAt', '<', asOf)
      .limit(shipmentMessageReadLimit + 1),
  );
  if (receipts.size > shipmentMessageReadLimit)
    throw new Error('Commitment closure receipt read exceeded its bound');

  const groups = receipts.docs.flatMap((doc) => {
    const row = decodeRecord<Records['commitmentDigestMentions']>(doc.data());
    return row.agentId === agentId && isCommitmentClosedGroup(row.momentKey)
      ? [{ row, storedId: doc.id, activityGeneration: doc.get('closureActivityGeneration') }]
      : [];
  });
  return Promise.all(
    groups.map(async ({ row, storedId, activityGeneration }) => {
      const notice =
        typeof row.id === 'string' &&
        storedId === documentKey(row.id) &&
        row.messageId === pulseNoticeMessageId(agentId, row.momentKey) &&
        row.deliveredAt instanceof Date
          ? await savedOwnedChatNotice(tx, store, row.messageId, agentId)
          : null;
      const hasSavedNotice = !!notice && matchesCommitmentClosedReceipt(row, notice);
      const claim = { momentKey: row.momentKey, kind: commitmentClosedKind, hasSavedNotice };
      if (!notice || !hasSavedNotice || notice.taskId != null) return { claim };
      const witnesses = Array.isArray(notice.parts)
        ? notice.parts.filter((part) => part?.type === 'data-closure-no-model-dispatch')
        : [];
      const publication: CommitmentClosureCostPublication = {
        kind: commitmentClosedKind,
        publicationKey: row.momentKey,
        messageId: notice.id,
        taskId: null,
        cardKeys: [],
        taskDone: true,
        canonicalPublication: true,
        noModelDispatch:
          witnesses.length === 1 &&
          witnesses[0]?.data?.momentKey === row.momentKey &&
          witnesses[0]?.data?.publishedAtMs === +row.deliveredAt,
        events: [],
        attempts: [],
      };
      return { claim, publication, activityGeneration };
    }),
  );
}

async function readCommitmentClosureCandidates(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  start: Date,
  asOf: Date,
  generation: string | null,
  records: Awaited<ReturnType<typeof readCommitmentClosureEvidence>>,
) {
  const holds = await tx.get(
    store
      .collection('commitments')
      .where('closureActivityHold.observedAt', '>=', start)
      .where('closureActivityHold.observedAt', '<', asOf)
      .select('id', 'agentId', 'status', 'resolvedAt', 'closureActivityHold')
      .limit(pulseDeliveryReadLimit + 1),
  );
  if (holds.size > pulseDeliveryReadLimit) return null;
  const groups = new Map<string, 'held' | 'saved' | 'unresolved'>();
  for (const doc of holds.docs) {
    if (doc.get('agentId') !== agentId) continue;
    const id = doc.get('id');
    const hold = doc.get('closureActivityHold');
    if (hold?.generation !== generation && typeof hold?.generation === 'string') continue;
    // Don't report only the saved groups when a current owner's hold cannot be verified.
    if (
      typeof id !== 'string' ||
      !id ||
      doc.id !== documentKey(id) ||
      doc.get('status') !== 'resolved' ||
      !doc.get('resolvedAt')?.isEqual(hold?.observedAt) ||
      typeof hold?.groupKey !== 'string' ||
      !isCommitmentClosedGroup(hold.groupKey) ||
      hold.generation !== generation
    )
      return null;
    groups.set(hold.groupKey, 'held');
  }
  for (const record of records) {
    const { momentKey } = record.claim;
    const status =
      record.publication &&
      record.activityGeneration === generation &&
      groups.get(momentKey) !== 'unresolved'
        ? 'saved'
        : 'unresolved';
    groups.set(momentKey, status);
  }
  if (!groups.size) return null;
  const dispositions = [...groups.values()];
  const unresolved = dispositions.filter((status) => status === 'unresolved').length;
  return {
    produced: unresolved ? null : groups.size,
    held: unresolved ? null : dispositions.filter((status) => status === 'held').length,
    unresolved,
  };
}

export function firestoreCommitmentClosurePublicationEvidence(
  store: InstallationStore,
  includeActivity = false,
) {
  return (agentId: string, asOf: Date) =>
    store.db.runTransaction(
      async (tx) => {
        const generation = privacyErasureGeneration(
          await tx.get(store.doc('privacyErasureJobs', agentId)),
          agentId,
        );
        const start = pulseDeliveryWindowStart(asOf);
        const records = await readCommitmentClosureEvidence(tx, store, agentId, start, asOf);
        return {
          publications: records.flatMap(({ publication }) => (publication ? [publication] : [])),
          candidates: includeActivity
            ? await readCommitmentClosureCandidates(
                tx,
                store,
                agentId,
                start,
                asOf,
                generation,
                records,
              ).catch(() => null)
            : null,
        };
      },
      { readOnly: true },
    );
}

export function firestoreCommitmentClosureCosts(store: InstallationStore) {
  const read = firestoreCommitmentClosurePublicationEvidence(store);
  return async (agentId: string, asOf: Date) => (await read(agentId, asOf)).publications;
}

/** The Firestore publisher saves the asked-gap marker and Chat message atomically. */
export async function firestoreCuriosityPublications(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  start: Date,
  asOf: Date,
) {
  const markers = await tx.get(
    store
      .collection('suggestions')
      .where('createdAt', '>=', start)
      .where('createdAt', '<', asOf)
      .select('id', 'agentId', 'origin', 'sourceRef', 'createdAt', 'conversationId')
      .limit(pulseDeliveryReadLimit + 1),
  );
  if (markers.size > pulseDeliveryReadLimit)
    throw new Error('Curiosity marker read exceeded its bound');
  const results = await Promise.all(
    markers.docs.map(async (doc) => {
      const row = decodeRecord<Records['suggestions']>(doc.data());
      if (
        row.agentId !== agentId ||
        row.origin !== 'curiosity' ||
        typeof row.id !== 'string' ||
        doc.id !== documentKey(row.id) ||
        typeof row.sourceRef !== 'string' ||
        !row.sourceRef ||
        !(row.createdAt instanceof Date)
      )
        return null;
      const id = curiosityMessageId(agentId, row.sourceRef);
      const notice = await savedOwnedChatNotice(tx, store, id, agentId);
      if (
        !notice ||
        notice.conversationId !== row.conversationId ||
        notice.createdAt.getTime() !== row.createdAt.getTime()
      )
        return null;
      const publication = curiosityPublication(agentId, row.sourceRef, notice);
      return publication ? { ...publication, messageId: notice.id, taskId: notice.taskId } : null;
    }),
  );
  return results.filter((publication) => publication !== null);
}

// Costs already reads Pulse and Weekly Review publications. Share the bounded
// message scan, but let each additional cohort fail independently.
export function firestoreSavedCostCardClaims(store: InstallationStore) {
  return (agentId: string, asOf: Date) =>
    store.db.runTransaction(
      async (tx) => {
        const candidates = await savedBriefingCandidates(
          tx,
          store,
          agentId,
          pulseDeliveryWindowStart(asOf),
          asOf,
          'costs',
        );
        const [morning, school, reconnect] = await Promise.allSettled([
          savedRankedClaims(tx, store, agentId, candidates),
          savedSchoolClaims(tx, store, agentId, candidates),
          savedCalendarReconnectClaims(tx, store, agentId, candidates.calendarReconnect),
        ]);
        return {
          morning: morning.status === 'fulfilled' ? morning.value : null,
          school: school.status === 'fulfilled' ? school.value : null,
          calendarReconnect: reconnect.status === 'fulfilled' ? reconnect.value : null,
        };
      },
      { readOnly: true },
    );
}

export function firestoreSavedRankedMorningClaims(
  store: InstallationStore,
): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const candidates = await savedBriefingCandidates(
          tx,
          store,
          agentId,
          pulseDeliveryWindowStart(asOf),
          asOf,
          'ranked',
        );
        return savedRankedClaims(tx, store, agentId, candidates);
      },
      { readOnly: true },
    );
}

export function firestoreSavedPulseDeliveryClaims(
  store: InstallationStore,
): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const start = pulseDeliveryWindowStart(asOf);
        const moments = await tx.get(
          store
            .collection('proactiveMoments')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', start)
            .where('deliveredAt', '<', asOf)
            .limit(pulseDeliveryReadLimit + 1),
        );
        if (moments.size > pulseDeliveryReadLimit)
          throw new Error('Pulse delivery read exceeded its bound');

        const candidates = await savedBriefingCandidates(tx, store, agentId, start, asOf);
        const { shipments } = candidates;
        const rankedClaims = await savedRankedClaims(tx, store, agentId, candidates);
        const schoolClaims = await savedSchoolClaims(tx, store, agentId, candidates);
        // The in-window moment and its saved Morning card describe a single
        // occurrence. Only the exact published message may verify bound rows.
        const scheduled = new Set(
          rankedClaims.flatMap(({ kind, momentKey, hasSavedNotice }) =>
            hasSavedNotice && (kind === shipmentDeliveryKind || kind === 'school-form-deadline')
              ? [momentKey]
              : [],
          ),
        );
        const reported = new Set<string>();
        async function savedShipment(moment: Records['proactiveMoments']) {
          const { momentKey, messageId } = moment;
          // Imported receipts without a message reference retain their historical lookup.
          if (messageId === undefined) return shipments.has(momentKey);
          if (moment.id !== proactiveMomentDocumentId(agentId, momentKey)) return false;
          if (scheduled.has(momentKey)) return true;
          // An on-demand briefing may have no scheduled task. Never let a
          // malformed scheduled publication fall back to an unrelated copy.
          if (
            typeof messageId !== 'string' ||
            !messageId ||
            messageId.startsWith('briefing:') ||
            !shipments.has(momentKey)
          )
            return false;
          const notice = await savedOwnedChatNotice(tx, store, messageId, agentId);
          return (
            !!notice &&
            !notice.taskId &&
            notice.createdAt >= start &&
            notice.createdAt < asOf &&
            moment.deliveredAt instanceof Date &&
            moment.deliveredAt <= notice.createdAt &&
            Array.isArray(notice.parts) &&
            !!readDeliveryNoticeCard(notice.parts, momentKey)
          );
        }
        // One combined Evening publication can issue several receipts. Resolve
        // its original Chat message and scheduled task only once per transaction.
        async function readEveningSchool(messageId: string) {
          const message = await savedOwnedChatNotice(tx, store, messageId, agentId);
          if (!message?.taskId) return null;
          const keys = eveningSchoolDeadlineKeys(message, agentId);
          if (!keys.length) return null;
          const task = decodeRecord<Records['tasks'] | undefined>(
            (await tx.get(store.doc('tasks', message.taskId))).data(),
          );
          return task?.id === message.taskId &&
            task.agentId === agentId &&
            hasEveningCommitmentCheck(task)
            ? { message, keys }
            : null;
        }
        const eveningSchools = new Map<string, ReturnType<typeof readEveningSchool>>();
        async function savedEveningSchool(moment: Records['proactiveMoments']) {
          const { messageId, momentKey } = moment;
          if (
            !isEveningSchoolDeadlineKey(momentKey) ||
            !messageId ||
            typeof messageId !== 'string' ||
            !isCombinedEveningRatingMessageId(messageId) ||
            !messageId.startsWith(`evening-look-ahead:combined:${agentId}:`) ||
            moment.id !== proactiveMomentDocumentId(agentId, momentKey)
          )
            return false;
          const read = eveningSchools.get(messageId) ?? readEveningSchool(messageId);
          eveningSchools.set(messageId, read);
          const saved = await read;
          return (
            !!saved &&
            saved.keys.includes(momentKey) &&
            matchesEveningSchoolReceipt(moment, agentId, saved.message, momentKey)
          );
        }
        const claims = await Promise.all(
          moments.docs.map(async (doc) => {
            const moment = decodeRecord<Records['proactiveMoments']>(doc.data());
            if (
              moment.agentId !== agentId ||
              typeof moment.id !== 'string' ||
              typeof moment.momentKey !== 'string' ||
              (doc.id !== documentKey(moment.id) &&
                !matchesEncodedBriefingMomentId(moment, doc.id)) ||
              !(moment.deliveredAt instanceof Date) ||
              !Number.isFinite(moment.deliveredAt.getTime())
            ) {
              throw new Error('Invalid Pulse delivery record');
            }

            const { momentKey, kind } = moment;
            // Only the health job's channel pointer can prove a reconnect notice.
            if (kind === 'calendar-reconnect') return null;
            // Imported PostgreSQL receipts use UUIDs. Grounded Morning bills
            // use encoded IDs and have their own briefing publication checks.
            const ordinary =
              isPulseRatingKind(kind) &&
              !isReasonedCalendarPulseKind(kind) &&
              !isTextOnlyProactiveNotice(kind);
            const historicalLookup =
              moment.messageId === undefined &&
              (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(moment.id) ||
                matchesEncodedBriefingMomentId(moment, doc.id));
            if (
              kind === 'leave-by' ||
              (kind === 'conflict-proposal' && publishedPulseNoticeId(agentId, kind, momentKey)) ||
              (ordinary && !historicalLookup)
            ) {
              const notice = await savedDirectPulseNotice(tx, store, moment, doc.id);
              return {
                momentKey,
                kind,
                hasSavedNotice:
                  !!notice &&
                  (kind === 'conflict-proposal'
                    ? hasCalendarConflictNotice(notice.parts, momentKey)
                    : isPulseRatingCard(notice.parts, momentKey, kind)),
              };
            }
            // Weekly rows require exact bindings from the saved publication reader.
            if (kind === vehicleServiceKind || isWeeklyLogisticsKind(kind))
              return { momentKey, kind, hasSavedNotice: false };
            if (kind === shipmentDeliveryKind) {
              reported.add(momentKey);
              return { momentKey, kind, hasSavedNotice: await savedShipment(moment) };
            }
            if (
              kind === 'school-form-deadline' &&
              momentKey.startsWith('school-form-deadline:evening:')
            )
              return { momentKey, kind, hasSavedNotice: await savedEveningSchool(moment) };
            if (kind === 'school-form-deadline' && moment.messageId !== undefined) {
              reported.add(momentKey);
              return {
                momentKey,
                kind,
                hasSavedNotice:
                  scheduled.has(momentKey) &&
                  moment.id === proactiveMomentDocumentId(agentId, momentKey),
              };
            }
            if (isTextOnlyProactiveNotice(kind) || kind === 'renewal') {
              const id = publishedPulseNoticeId(agentId, kind, momentKey);
              // Older receipts omit the pointer. An explicit one must agree with the publication.
              const notice =
                id && (moment.messageId === undefined || moment.messageId === id)
                  ? await savedOwnedChatNotice(tx, store, id, agentId)
                  : null;
              return {
                momentKey,
                kind,
                hasSavedNotice:
                  notice?.createdAt.getTime() === moment.deliveredAt.getTime() &&
                  (kind !== 'renewal' || hasRenewalDigestNotice(notice.parts)),
              };
            }

            // Pulse stamps the message and moment together. Looking up that timestamp also
            // supports imported messages whose original IDs differ from Firestore's stable ID.
            const notices = await tx.get(
              store
                .collection('messages')
                .where('createdAt', '==', moment.deliveredAt)
                .limit(pulseDeliveryReadLimit + 1),
            );
            if (notices.size > pulseDeliveryReadLimit)
              throw new Error('Pulse notice match exceeded its bound');
            const chatIds = [
              ...new Set(
                notices.docs.flatMap((notice) => {
                  const row = decodeRecord<Records['messages']>(notice.data());
                  return row.role === 'assistant' &&
                    row.origin === 'assistant' &&
                    !row.hiddenAt &&
                    typeof row.id === 'string' &&
                    notice.id === documentKey(row.id) &&
                    typeof row.conversationId === 'string' &&
                    row.conversationId &&
                    (kind !== 'bill-due' || !hasMorningBriefingMessageKey(row)) &&
                    hasPulseNoticeCard(row.parts, moment.momentKey)
                    ? [row.conversationId]
                    : [];
                }),
              ),
            ];
            const chats = chatIds.length
              ? await tx.getAll(...chatIds.map((id) => store.doc('conversations', id)))
              : [];
            const hasSavedNotice = chats.some((chat) => {
              const id = chat.get('id');
              return (
                chat.exists &&
                chat.get('agentId') === agentId &&
                (!ordinary || chat.get('channel') === 'chat') &&
                typeof id === 'string' &&
                chat.id === documentKey(id)
              );
            });
            return { momentKey: moment.momentKey, kind: moment.kind, hasSavedNotice };
          }),
        );

        // The briefing's admission clock may precede this window even though
        // the matching card's saved message is inside it.
        for (const momentKey of shipments) {
          if (reported.has(momentKey) || scheduled.has(momentKey)) continue;
          const matches = await tx.get(
            store
              .collection('proactiveMoments')
              .where('momentKey', '==', momentKey)
              .limit(pulseDeliveryReadLimit + 1),
          );
          if (matches.size > pulseDeliveryReadLimit)
            throw new Error('Shipment claim read exceeded its bound');
          for (const doc of matches.docs) {
            const row = decodeRecord<Records['proactiveMoments']>(doc.data());
            if (
              row.agentId === agentId &&
              row.kind === shipmentDeliveryKind &&
              typeof row.id === 'string' &&
              doc.id === documentKey(row.id) &&
              (await savedShipment(row))
            ) {
              claims.push({ momentKey, kind: shipmentDeliveryKind, hasSavedNotice: true });
              break;
            }
          }
        }
        const [closure, curiosity, calendarReconnect] = await Promise.all([
          readCommitmentClosureEvidence(tx, store, agentId, start, asOf),
          firestoreCuriosityPublications(tx, store, agentId, start, asOf),
          savedCalendarReconnectClaims(tx, store, agentId, candidates.calendarReconnect),
        ]);
        return distinctDueCommitmentClaims([
          ...claims.filter((claim) => claim !== null),
          ...calendarReconnect,
          ...closure.map(({ claim }) => claim),
          ...rankedClaims.filter(({ momentKey }) => !reported.has(momentKey)),
          ...schoolClaims,
          ...curiosity.map(({ momentKey, kind }) => ({ momentKey, kind, hasSavedNotice: true })),
        ]);
      },
      { readOnly: true },
    );
}
