import { createHash } from 'node:crypto';
import {
  type BirthdayGiftReference,
  type BirthdayReminder,
  type BriefingDelivery,
  birthdayGiftOrderTarget,
  birthdayReminderIsCurrent,
  birthdayReminderReceiptField,
  birthdayReminders,
  birthdayStackLeadMomentKey,
  briefingDeliveryFromSource,
  currentSchoolDeadlineCandidates,
  type InvitationReminderSlot,
  momentReceiptId,
  morningBirthdayKey,
  ordinaryBirthdayRatingKey,
  ownerLocalDay,
  parseSignal,
  pulseDeliveryReadLimit,
  type Records,
  readDeliveryNoticeCard,
  type SchoolDeadlineCandidate,
  sameBirthdayGift,
  sameBirthdayGiftTarget,
  sameBriefingDelivery,
  savedMorningStackParts,
  schoolDeadlineMomentKey,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreBirthdayOrderFeedbackAuthority } from './birthday-gift-idea.js';
import { readFirestoreDeliveryText } from './briefing.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { readFirestoreSchoolDeadlines } from './school-deadline-briefing.js';
import { readFirestoreSchoolDeadlinePreference } from './school-deadline-settings.js';
import { readFirestoreInvitationReminderEvidence } from './signals.js';
import { decodeRecord, type InstallationStore, proactiveMomentDocumentId } from './store.js';

type SchoolProof = Pick<
  SchoolDeadlineCandidate,
  'ingestId' | 'messageId' | 'providerMessageId' | 'revision' | 'bodyHash'
>;
type BirthdayRowProof = {
  kind: 'gift-ship-by' | 'occasion-lead';
  birthdayStage: 'ship' | 'prepare' | 'wish';
  contactId: string;
  timeZone: string;
  rowRevision?: string;
};

export type MorningSourceRatingProof =
  | BirthdayRowProof
  | { kind: 'delivery-today'; delivery: BriefingDelivery }
  | {
      kind: 'school-form-deadline';
      deadline: SchoolProof;
      cutoff: string;
      scheduleId: string;
      revision: string;
      since?: Date;
    }
  | { kind: 'rsvp-pending'; signalId: string; slot: InvitationReminderSlot }
  | { kind: 'gift-ship-by'; reminder: BirthdayReminder; timeZone: string; rowRevision?: string }
  | {
      kind: 'occasion-lead';
      reminder: BirthdayReminder;
      timeZone: string;
      gift: BirthdayGiftReference;
      rowRevision?: string;
    };

type Row = {
  title?: unknown;
  detail?: unknown;
  publishedMomentKey?: unknown;
  source?: { href?: unknown };
};
const sectionsForRating = [
  {
    title: 'School deadlines',
    type: 'attention',
    kind: 'school-form-deadline',
    key: /^school-form-deadline:/,
  },
  {
    title: 'RSVP reminders',
    type: 'attention',
    kind: 'rsvp-pending',
    key: /^rsvp-pending:(?:first|deadline):/,
  },
  {
    title: 'People and important dates',
    type: 'upcoming',
    kind: 'gift-ship-by',
    key: /^gift-ship-by:(?:advance:|ship:[a-f0-9]{64}$)/,
  },
  {
    title: 'People and important dates',
    type: 'upcoming',
    kind: 'occasion-lead',
    key: /^occasion-lead:(?:gift-order:|(?:prepare|wish):[a-f0-9]{64}$)/,
  },
  {
    title: 'Other deliveries today',
    type: 'upcoming',
    kind: 'delivery-today',
    key: /^delivery-today:gmail:[^\s/]{1,180}$/,
  },
] as const;

// Both clients validate this limit across all embedded Morning sections.
export const MAX_MORNING_SOURCE_RATING_IDS = 28;

type MorningSourceRow = {
  cardId: string;
  kind: MorningSourceRatingProof['kind'];
  row: Row;
  standalone?: { index: number; available: boolean } & (
    | { date: string; rankedBirthday?: never }
    | { rankedBirthday: { due: string; shipBy?: string }; date?: never }
  );
};

export function morningSourceRatingEnvelope(parts: readonly unknown[], taskId: string) {
  const stack = savedMorningStackParts(parts, taskId);
  if (!stack || !Array.isArray(stack.sections)) return null;
  const index = stack.firstCardIndex - 1;
  const { data } = parts[index] as { data: Record<string, unknown> };
  if (data.presentation != null || data.review === 'weekly') return null;
  const sections = stack.sections as ({ type?: string; title?: string; items?: Row[] } | null)[];
  const counts = new Map<string, number>();
  const count = (key: unknown) => {
    if (typeof key === 'string') counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const part of parts as ({ type?: unknown; data?: { id?: unknown } } | null)[]) {
    if (part?.type === 'data-card') count(part.data?.id);
  }
  for (const section of sections) {
    if (Array.isArray(section?.items))
      for (const row of section.items) count(row?.publishedMomentKey);
  }
  // Preserve existing controls first. Previously sections over seven rows
  // were skipped entirely, so they can use the remaining slots.
  const extended = (section: (typeof sections)[number]) =>
    Array.isArray(section?.items) && section.items.length > 7;
  const ordered = [...sections].sort((a, b) => Number(extended(a)) - Number(extended(b)));
  const rows: MorningSourceRow[] = ordered.flatMap((section) => {
    const matches = sectionsForRating.filter(
      ({ type, title }) => section?.type === type && section.title === title,
    );
    if (
      !matches.length ||
      !Array.isArray(section?.items) ||
      section.items.length > pulseDeliveryReadLimit ||
      sections.filter(
        (candidate) => candidate?.type === section.type && candidate?.title === section.title,
      ).length !== 1
    )
      return [];
    return section.items.flatMap((row) => {
      const cardId = row?.publishedMomentKey;
      if (typeof cardId !== 'string' || cardId.length > 256) return [];
      const expected = matches.find(({ key }) => key.test(cardId));
      return expected &&
        counts.get(cardId) === 1 &&
        typeof row.title === 'string' &&
        row.title.trim()
        ? [{ cardId, kind: expected.kind, row }]
        : [];
    });
  });
  // Ranked gift orders and advance shipping reminders use the same source
  // receipts as section items, but put their controls on the card itself.
  for (const [offset, card] of stack.cards.entries()) {
    const { stage, occasionId, occurrence, due, shipBy } = card.occasionReminder ?? {};
    if (
      card.category !== 'occasion' ||
      (stage !== 'order' && stage !== 'ship-ahead') ||
      typeof occasionId !== 'string' ||
      !occasionId ||
      typeof occurrence !== 'string' ||
      typeof due !== 'string' ||
      (shipBy !== undefined && typeof shipBy !== 'string') ||
      card.id !== birthdayStackLeadMomentKey({ stage, occasionId, occurrence }) ||
      counts.get(card.id) !== 1 ||
      typeof card.title !== 'string' ||
      !card.title.trim() ||
      typeof card.summary !== 'string' ||
      !card.summary.trim()
    )
      continue;
    rows.push({
      cardId: card.id,
      kind: stage === 'order' ? 'occasion-lead' : 'gift-ship-by',
      row: { title: card.title, detail: card.summary },
      standalone: {
        index: stack.firstCardIndex + offset,
        available: card.pulseRatingAvailable === true,
        rankedBirthday: { due, shipBy },
      },
    });
  }
  const supportingCards = parts.slice(stack.firstCardIndex + stack.cards.length);
  for (const [offset, part] of supportingCards.entries()) {
    const data = (part as { data?: { id?: unknown; pulseRatingAvailable?: unknown } } | null)?.data;
    const id = data?.id;
    if (
      typeof id !== 'string' ||
      counts.get(id) !== 1 ||
      !/^delivery-today:gmail:[^\s/]{1,180}$/.test(id)
    )
      continue;
    const card = readDeliveryNoticeCard([part], id);
    if (!card) continue;
    rows.push({
      cardId: id,
      kind: 'delivery-today',
      row: { title: card.data.title },
      standalone: {
        index: stack.firstCardIndex + stack.cards.length + offset,
        available: data?.pulseRatingAvailable === true,
        date: card.date,
      },
    });
  }
  return { index, rows, marker: data.morningSourceRatingIds };
}

export function savedMorningSourceRatingRows(parts: unknown, taskId: string) {
  if (!Array.isArray(parts)) return [];
  return markedMorningRows(morningSourceRatingEnvelope(parts, taskId));
}

export function markedMorningRows(envelope: ReturnType<typeof morningSourceRatingEnvelope>) {
  const ids = envelope?.marker;
  if (!envelope) return [];
  const standalone = envelope.rows.filter(({ standalone }) => standalone?.available === true);
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > MAX_MORNING_SOURCE_RATING_IDS ||
    new Set(ids).size !== ids.length
  )
    return standalone;
  const rows = envelope.rows.filter(
    ({ cardId, standalone }) => !standalone && ids.includes(cardId),
  );
  return rows.length === ids.length ? [...rows, ...standalone] : standalone;
}

type SavedRow = ReturnType<typeof savedMorningSourceRatingRows>[number];
type MorningPublication = Pick<Records['messages'], 'id' | 'taskId' | 'createdAt'>;

/** Only the issued rows are evidence. Verdict and dismissal are independent of delivery. */
export async function verifiedBirthdayRows(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: MorningPublication,
  rows: readonly SavedRow[],
  rankedIds: ReadonlySet<string>,
) {
  if (!rows.length || !message.taskId || !(message.createdAt instanceof Date)) return [];
  const saved = await tx.get(store.doc('pulseCardRatings', message.id));
  const binding = decodeRecord<ScheduledCardRatings | undefined>(saved.data());
  if (
    binding?.source !== 'morning-stack' ||
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.taskId !== message.taskId ||
    !(binding.deliveredAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(binding.cards)
  )
    return [];
  const entries = rows.flatMap((row) => {
    const matches = binding.cards.filter((card) => card?.cardId === row.cardId);
    const proof = matches[0]?.morningSourceProof;
    // Older advance and order receipts lack a revision of the actual displayed text.
    if (
      matches.length !== 1 ||
      (proof?.kind !== 'gift-ship-by' && proof?.kind !== 'occasion-lead') ||
      !proof.rowRevision ||
      proof.rowRevision !== birthdayRowRevision(row.row)
    )
      return [];
    return [{ row, proof }];
  });
  const live = await liveMorningSourceRatingKeys(tx, store, agentId, message, entries, rankedIds);
  return entries.flatMap(({ row }) =>
    live.has(row.cardId) ? [{ kind: row.kind, momentKey: row.cardId, hasSavedNotice: true }] : [],
  );
}

export function birthdayRowRevision(row: Row) {
  if (typeof row.title !== 'string' || typeof row.detail !== 'string' || !row.detail.trim())
    return null;
  return createHash('sha256')
    .update(JSON.stringify([row.title, row.detail]))
    .digest('hex');
}

async function readBirthdaySource(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  contactId: string,
) {
  const [contact, page] = await Promise.all([
    tx.get(store.doc('contacts', contactId)),
    tx.get(
      store
        .collection('occasions')
        .where('agentId', '==', agentId)
        .where('contactId', '==', contactId)
        .where('kind', '==', 'birthday')
        .where('quarantined', '==', false)
        .limit(2),
    ),
  ]);
  const name = contact.get('name');
  const source = page.docs[0];
  if (
    contact.get('id') !== contactId ||
    (contact.get('agentId') !== undefined && contact.get('agentId') !== agentId) ||
    typeof name !== 'string' ||
    !source ||
    page.size !== 1
  )
    return null;
  const occasion = decodeRecord<Records['occasions']>(source.data());
  if (!occasion.id || source.id !== store.doc('occasions', occasion.id).id) return null;
  return { occasion, name };
}

// Ship-day, preparation and wishes have separate receipt fields on the same occasion.
// Validate the original delivery day even when feedback is given later.
async function currentBirthdayRow(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: MorningPublication,
  row: SavedRow,
  proof: BirthdayRowProof,
  ownerTimeZone: string,
  rankedIds?: ReadonlySet<string>,
) {
  const { contactId, birthdayStage, timeZone, rowRevision } = proof;
  if (
    !rowRevision ||
    rowRevision !== birthdayRowRevision(row.row) ||
    typeof contactId !== 'string' ||
    !contactId ||
    timeZone !== ownerTimeZone ||
    !(message.createdAt instanceof Date) ||
    (birthdayStage !== 'ship' && birthdayStage !== 'prepare' && birthdayStage !== 'wish')
  )
    return null;
  const source = await readBirthdaySource(tx, store, agentId, contactId);
  if (!source) return null;
  const { occasion, name } = source;
  const current = birthdayReminders([occasion], name, message.createdAt, timeZone).find(
    (reminder) => reminder.stage === birthdayStage,
  );
  return current &&
    !rankedIds?.has(morningBirthdayKey(current)) &&
    current.occurrence === occasion[birthdayReminderReceiptField(birthdayStage)] &&
    ordinaryBirthdayRatingKey(current) === row.cardId
    ? row.cardId
    : null;
}

export async function liveMorningSourceRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: MorningPublication,
  entries: readonly { row: SavedRow; proof?: MorningSourceRatingProof }[],
  rankedIds?: ReadonlySet<string>,
) {
  const live = new Set<string>();
  if (!entries.length) return live;
  const [ownerDoc, erasure] = await tx.getAll(
    store.doc('agents', agentId),
    store.doc('privacyErasureJobs', agentId),
  );
  const owner = decodeRecord<Records['agents'] | undefined>(ownerDoc?.data());
  if (
    owner?.id !== agentId ||
    (erasure?.exists &&
      (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status'))))
  )
    return live;
  const matches = await Promise.all(
    entries.map(async ({ row, proof }) => {
      if (!proof || proof.kind !== row.kind) return null;
      if ('birthdayStage' in proof)
        return currentBirthdayRow(
          tx,
          store,
          agentId,
          message,
          row,
          proof,
          owner.timezone,
          rankedIds,
        );
      const { cardId } = row;
      const momentKind =
        proof.kind === 'school-form-deadline' || proof.kind === 'delivery-today'
          ? proof.kind
          : null;
      const id = momentKind
        ? proactiveMomentDocumentId(agentId, cardId)
        : momentReceiptId(agentId, cardId);
      const scan = await tx.get(
        store.doc(momentKind ? 'proactiveMoments' : 'commitmentDigestMentions', id),
      );
      const receipt = decodeRecord<Records['commitmentDigestMentions'] | undefined>(scan.data());
      if (
        receipt?.id !== id ||
        receipt.agentId !== agentId ||
        receipt.momentKey !== cardId ||
        receipt.messageId !== message.id ||
        !(receipt.deliveredAt instanceof Date) ||
        (proof.kind !== 'delivery-today' && +receipt.deliveredAt !== +message.createdAt) ||
        (momentKind && scan.get('kind') !== momentKind)
      )
        return null;
      if (proof.kind === 'delivery-today') {
        const expected = proof.delivery;
        if (
          expected?.momentKey !== cardId ||
          !/^[a-f0-9]{64}$/.test(expected.signalId) ||
          typeof expected.ingestId !== 'string' ||
          !expected.ingestId ||
          expected.ingestId.length > 512 ||
          ownerLocalDay(owner.timezone, receipt.deliveredAt) !== expected.deliveryDate ||
          row.row.title !== `Delivery ${expected.shipmentReference} expected today` ||
          (row.standalone
            ? row.standalone.date !== expected.deliveryDate
            : row.row.detail !== `${expected.deliveryDate} · Is someone home?`)
        )
          return null;
        const [signalDoc, ingestDoc] = await tx.getAll(
          store.doc('signals', expected.signalId),
          store.doc('emailIngest', expected.ingestId),
        );
        const ingest = decodeRecord<Records['emailIngest'] | undefined>(ingestDoc?.data());
        if (ingest?.id !== expected.ingestId || !signalDoc?.exists) return null;
        const text = await readFirestoreDeliveryText(store, agentId, ingest, tx, true);
        return text !== null &&
          sameBriefingDelivery(
            briefingDeliveryFromSource(
              parseSignal(decodeRecord(signalDoc.data())),
              ingest,
              text,
              agentId,
              expected.deliveryDate,
              store.now(),
            ),
            expected,
          )
          ? cardId
          : null;
      }
      if (proof.kind === 'school-form-deadline') {
        const preference = await readFirestoreSchoolDeadlinePreference(store, agentId, tx);
        if (
          !preference ||
          preference.revision !== proof.revision ||
          preference.scheduleId !== proof.scheduleId ||
          !preference.scheduleEnabled
        )
          return null;
        const evidence = await readFirestoreSchoolDeadlines(
          store,
          agentId,
          proof.cutoff,
          store.now(),
          proof.since,
          tx,
        );
        const current = currentSchoolDeadlineCandidates(evidence, store.now(), {
          includeSnoozed: true,
        }).find((item) => item.ingestId === proof.deadline.ingestId);
        return current &&
          current.messageId === proof.deadline.messageId &&
          current.providerMessageId === proof.deadline.providerMessageId &&
          current.bodyHash === proof.deadline.bodyHash &&
          current.revision === proof.deadline.revision &&
          schoolDeadlineMomentKey(current) === cardId &&
          current.cutoff.formName === row.row.title &&
          row.row.source?.href ===
            `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(current.providerMessageId)}`
          ? cardId
          : null;
      }
      if (proof.kind === 'rsvp-pending') {
        const evidence = await readFirestoreInvitationReminderEvidence(
          tx,
          store,
          owner,
          proof.slot,
          message.createdAt,
          proof.signalId,
        );
        const current = evidence?.candidate.eligible.find(({ momentKey }) => momentKey === cardId);
        return current &&
          current.title === row.row.title &&
          row.row.source?.href ===
            `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(current.providerMessageId)}`
          ? cardId
          : null;
      }
      const { reminder, timeZone } = proof;
      const ranked = row.standalone?.rankedBirthday;
      if (
        ranked &&
        (!proof.rowRevision || ranked.due !== reminder?.due || ranked.shipBy !== reminder?.shipBy)
      )
        return null;
      if (
        !reminder ||
        (proof.rowRevision !== undefined && proof.rowRevision !== birthdayRowRevision(row.row)) ||
        reminder.stage !== (proof.kind === 'occasion-lead' ? 'order' : 'ship-ahead') ||
        owner.timezone !== timeZone ||
        birthdayStackLeadMomentKey(reminder) !== cardId
      )
        return null;
      const source = await readBirthdaySource(tx, store, agentId, reminder.contactId);
      if (
        !source ||
        !birthdayReminderIsCurrent(
          reminder,
          [source.occasion],
          source.name,
          message.createdAt,
          timeZone,
        )
      )
        return null;
      if (proof.kind === 'gift-ship-by') return cardId;
      if (!proof.gift || !sameBirthdayGiftTarget(birthdayGiftOrderTarget(reminder), proof.gift))
        return null;
      const gift = await readFirestoreBirthdayOrderFeedbackAuthority(
        store,
        tx,
        agentId,
        proof.gift,
        message.createdAt,
        store.now(),
      );
      return gift && sameBirthdayGift(gift.reference, proof.gift) ? cardId : null;
    }),
  );
  for (const cardId of matches) if (cardId) live.add(cardId);
  return live;
}
