import { createHash } from 'node:crypto';
import {
  CARE_LEAD_SCHEDULE,
  type ConfirmedCareFence,
  checksumV3,
  confirmedCareFence,
  isCareLeadSchedule,
  isWeeklyReviewSchedule,
  onCallBindingCurrent,
  type PulseDeliveryClaim,
  type Records,
  type SchoolCareAuthority,
  type SchoolCareOnCallFence,
  savedWeeklyReviewEvidence,
  scheduledRatingCards,
  schoolCareDeliveryReceiptName,
  schoolCareRatingKind,
  type WeeklyCarePlanFence,
  weeklyCarePlanFence,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, type InstallationStore } from './store.js';
import {
  firestoreCaregiverCoverageCurrent,
  firestoreSchoolCareCurrent,
  firestoreWeeklyCareCurrent,
} from './weekly-care-plans.js';

export type SchoolLeadRatingCandidate = {
  cardId: string;
  school: SchoolCareAuthority;
  plan?: WeeklyCarePlanFence;
  caregiver?: ConfirmedCareFence;
  onCall?: SchoolCareOnCallFence;
  expiresAt: Date;
};
export type SchoolLeadRatingProof = SchoolLeadRatingCandidate & { contentRevision: string };
export type WeeklySchoolRatingCandidate = SchoolLeadRatingCandidate & { index: number };

type SchoolRow = {
  title?: unknown;
  detail?: unknown;
  weeklySchoolRatingId?: unknown;
  weeklyOnCallRatingId?: unknown;
  weeklyConflictRatingId?: unknown;
  source?: unknown;
};
type SchoolPart = {
  type?: unknown;
  data?: {
    id?: unknown;
    kind?: unknown;
    presentation?: unknown;
    date?: unknown;
    timeZone?: unknown;
    sections?: { type?: unknown; title?: unknown; items?: SchoolRow[] }[];
  };
};

export function leadScheduleId(task: Records['tasks']) {
  const trigger = task.trigger as {
    source?: string;
    externalEventId?: string;
    payload?: { job?: string; schedule?: string; scheduleId?: string; occurrenceId?: string };
  } | null;
  const payload = trigger?.payload;
  const occurrence = task.externalEventId;
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.parentTaskId ||
    task.conversationId ||
    trigger?.source !== 'schedule' ||
    payload?.job !== CARE_LEAD_SCHEDULE.taskTemplate.job ||
    payload.schedule !== CARE_LEAD_SCHEDULE.name ||
    typeof payload.scheduleId !== 'string' ||
    !payload.scheduleId ||
    payload.scheduleId.length > 128 ||
    !occurrence ||
    trigger.externalEventId !== occurrence ||
    payload.occurrenceId !== occurrence
  )
    return null;
  const prefix = `schedule:${payload.scheduleId}:`;
  const time = new Date(occurrence.slice(prefix.length));
  return occurrence.startsWith(prefix) &&
    Number.isFinite(+time) &&
    occurrence === prefix + time.toISOString()
    ? payload.scheduleId
    : null;
}

function schoolRowRevision(part: SchoolPart, item: SchoolRow | null | undefined) {
  if (
    !item ||
    typeof item.title !== 'string' ||
    !item.title.trim() ||
    typeof item.detail !== 'string'
  )
    return null;
  return createHash('sha256')
    .update(JSON.stringify([part.data?.date, part.data?.timeZone, item.title, item.detail]))
    .digest('hex');
}

function revisionFor(raw: unknown) {
  const part = raw as SchoolPart | null;
  const sections = part?.data?.sections;
  if (!Array.isArray(sections) || sections.length !== 1) return null;
  const [section] = sections;
  if (
    !section ||
    section.type !== 'attention' ||
    section.title !== 'School break coverage' ||
    !Array.isArray(section.items) ||
    section.items.length !== 1
  )
    return null;
  return part ? schoolRowRevision(part, section.items[0]) : null;
}

const weeklySchoolTitle = 'Week-ahead logistics';

export function hasWeeklySchoolPublicationRows(parts: readonly unknown[]) {
  return (parts as readonly (SchoolPart | null)[]).some(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      Array.isArray(part.data.sections) &&
      part.data.sections.some(
        (section) =>
          section?.title === weeklySchoolTitle &&
          Array.isArray(section.items) &&
          section.items.some((row) => typeof row?.weeklySchoolRatingId === 'string'),
      ),
  );
}

export function weeklyLogisticsSection(parts: readonly unknown[], task: Records['tasks']) {
  if (task.parentTaskId || task.conversationId) return null;
  const evidence = savedWeeklyReviewEvidence(parts, task);
  if (evidence?.kind !== 'weekly-review') return null;
  const cards = parts as readonly (SchoolPart | null)[];
  const partIndex = cards.findIndex(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      part.data.id === evidence.publicationKey,
  );
  const part = cards[partIndex];
  const sections = part?.data?.sections;
  if (!part || !Array.isArray(sections)) return null;
  const matches = sections.flatMap((section, index) =>
    section?.type === 'attention' && section.title === weeklySchoolTitle ? [index] : [],
  );
  const [sectionIndex] = matches;
  if (matches.length !== 1 || sectionIndex == null) return null;
  const rows = sections[sectionIndex]?.items;
  return Array.isArray(rows) && rows.length <= 7
    ? { evidence, part, partIndex, sections, sectionIndex, rows }
    : null;
}

export function prepareWeeklySchoolCardRatings(
  agentId: string,
  messageId: string,
  task: Records['tasks'],
  parts: readonly unknown[],
  deliveredAt: Date,
  candidates: readonly WeeklySchoolRatingCandidate[],
) {
  if (task.agentId !== agentId || candidates.length > 7) return null;
  const section = weeklyLogisticsSection(parts, task);
  if (!section) return null;
  const byIndex = new Map(candidates.map((candidate) => [candidate.index, candidate]));
  if (
    byIndex.size !== candidates.length ||
    new Set(candidates.map(({ cardId }) => cardId)).size !== candidates.length
  )
    return null;
  const cards: ScheduledCardRatings['cards'] = [];
  const items = section.rows.map((row, index) => {
    const candidate = byIndex.get(index);
    const contentRevision = schoolRowRevision(section.part, row);
    if (
      !candidate ||
      !contentRevision ||
      candidate.school.ownerId !== agentId ||
      !(candidate.expiresAt > deliveredAt) ||
      !schoolCareRatingKind(candidate.cardId)
    )
      return row;
    const { cardId, school, plan, caregiver, onCall, expiresAt } = candidate;
    cards.push({
      cardId,
      schoolLeadProof: { cardId, school, plan, caregiver, onCall, expiresAt, contentRevision },
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    });
    return { ...row, weeklySchoolRatingId: cardId };
  });
  if (!cards.length) return null;
  const binding: ScheduledCardRatings = {
    source: 'weekly-review',
    agentId,
    messageId,
    taskId: task.id,
    deliveredAt,
    cards,
  };
  const sections = section.sections.map((row, index) =>
    index === section.sectionIndex ? { ...row, items } : row,
  );
  return {
    binding,
    parts: parts.map((part, index) =>
      index === section.partIndex
        ? { ...section.part, data: { ...section.part.data, sections } }
        : part,
    ),
  };
}

export function savedWeeklySchoolRatingRows(parts: unknown, task: Records['tasks']) {
  if (!Array.isArray(parts)) return null;
  const section = weeklyLogisticsSection(parts, task);
  if (!section) return null;
  const candidates = section.rows.flatMap((row) =>
    row?.weeklySchoolRatingId == null ? [] : [row],
  );
  const rows = candidates.flatMap((row) => {
    const cardId = row.weeklySchoolRatingId;
    if (typeof cardId !== 'string') return [];
    const kind = schoolCareRatingKind(cardId);
    const contentRevision = schoolRowRevision(section.part, row);
    return kind && contentRevision ? [{ cardId, kind, contentRevision }] : [];
  });
  const markerCount = section.sections.reduce(
    (n, section) =>
      n +
      (Array.isArray(section?.items)
        ? section.items.filter((row) => row?.weeklySchoolRatingId != null).length
        : 0),
    0,
  );
  if (rows.length !== markerCount || new Set(rows.map(({ cardId }) => cardId)).size !== rows.length)
    return null;
  return { scheduleId: section.evidence.scheduleId, rows };
}

// Stored only with the private rating binding. Owner feedback can change
// later without changing the source proofs or the publishing operation.
function schoolCarePublicationDigest(
  binding: ScheduledCardRatings,
  occurrenceId: string,
  conversationId: string,
  leadDays: 14 | 3,
) {
  try {
    return checksumV3([
      'school-care:no-model:v1',
      binding.agentId,
      binding.taskId,
      occurrenceId,
      conversationId,
      binding.messageId,
      binding.deliveredAt,
      leadDays,
      binding.cards.map(({ cardId, schoolLeadProof }) => [cardId, schoolLeadProof]),
    ]);
  } catch {
    // An unencodable proof cannot block publication or establish a cost.
    return null;
  }
}

export function prepareSchoolLeadCardRatings(
  agentId: string,
  messageId: string,
  task: Records['tasks'],
  parts: readonly unknown[],
  deliveredAt: Date,
  candidates: readonly SchoolLeadRatingCandidate[],
  publication?: { conversationId: string; leadDays: 14 | 3 },
) {
  if (task.agentId !== agentId || !leadScheduleId(task) || candidates.length > 32) return null;
  const proofs = new Map(candidates.map((candidate) => [candidate.cardId, candidate]));
  if (proofs.size !== candidates.length) return null;
  const selected = scheduledRatingCards('school-care-lead', parts, task.id).flatMap(
    ({ cardId, index }) => {
      const proof = proofs.get(cardId);
      const contentRevision = revisionFor(parts[index]);
      return proof &&
        contentRevision &&
        proof.school.ownerId === agentId &&
        proof.expiresAt > deliveredAt
        ? [{ index, cardId, schoolLeadProof: { ...proof, contentRevision } }]
        : [];
    },
  );
  if (!selected.length) return null;
  const targets = new Set(selected.map(({ index }) => index));
  const binding: ScheduledCardRatings = {
    source: 'school-care-lead',
    agentId,
    messageId,
    taskId: task.id,
    deliveredAt,
    cards: selected.map(({ cardId, schoolLeadProof }) => ({
      cardId,
      schoolLeadProof,
      verdict: null,
      operationId: null,
      ratedAt: null,
      revision: 0,
    })),
  };
  if (publication && task.externalEventId && selected.length === parts.length) {
    const digest = schoolCarePublicationDigest(
      binding,
      task.externalEventId,
      publication.conversationId,
      publication.leadDays,
    );
    if (digest) binding.schoolCarePublicationDigest = digest;
  }
  return {
    binding,
    parts: parts.map((part, index) => {
      if (!targets.has(index)) return part;
      const saved = part as { type: string; data: Record<string, unknown> };
      return { ...saved, data: { ...saved.data, pulseRatingAvailable: true } };
    }),
  };
}

export async function liveSchoolRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  scheduleId: string | null,
  message: Records['messages'],
  binding: ScheduledCardRatings,
  selected: readonly { cardId: string; kind: string; contentRevision: string | null }[],
  firstCard = 0,
) {
  const live = new Set<string>();
  if (!scheduleId || !selected.length || selected.length > 32) return live;
  const [privacy, schedule] = await tx.getAll(
    store.doc('privacyErasureJobs', agentId),
    store.doc('schedules', scheduleId),
  );
  const row = decodeRecord<Records['schedules'] | undefined>(schedule?.data());
  if (
    (privacy?.exists &&
      (privacy.get('agentId') !== agentId || privacyErasureIsActive(privacy.get('status')))) ||
    row?.id !== scheduleId ||
    row.agentId !== agentId ||
    (binding.source === 'weekly-review' ? !isWeeklyReviewSchedule(row) : !isCareLeadSchedule(row))
  )
    return live;
  const now = store.now();
  const onCallState = binding.cards
    .slice(firstCard)
    .some(({ schoolLeadProof }) => schoolLeadProof?.onCall)
    ? (await readFirestoreHouseholdCalendarInTransaction(tx, store, agentId)).household
    : null;
  const rows = await Promise.all(
    selected.map(async ({ cardId, contentRevision, kind }, position) => {
      const card = binding.cards[firstCard + position];
      const proof = card?.schoolLeadProof;
      const school = proof?.school;
      const plan = proof?.plan && weeklyCarePlanFence.safeParse(proof.plan);
      const caregiver = proof?.caregiver && confirmedCareFence.safeParse(proof.caregiver);
      if (
        card?.cardId !== cardId ||
        proof?.cardId !== cardId ||
        !school ||
        school.ownerId !== agentId ||
        typeof school.childId !== 'string' ||
        !school.childId ||
        school.childId.length > 512 ||
        typeof school.schoolRevision !== 'string' ||
        !school.schoolRevision ||
        typeof proof.contentRevision !== 'string' ||
        proof.contentRevision !== contentRevision ||
        !(proof.expiresAt instanceof Date) ||
        !(proof.expiresAt > now) ||
        (kind === 'break-coverage' && !plan) ||
        (plan &&
          (!plan.success ||
            plan.data.ownerId !== agentId ||
            plan.data.childId !== school.childId ||
            plan.data.schoolRevision !== school.schoolRevision)) ||
        (caregiver && (!caregiver.success || caregiver.data.ownerId !== agentId)) ||
        (proof.onCall &&
          (proof.onCall.binding?.ownerId !== agentId ||
            !(Date.parse(proof.onCall.expiresAt) > +now) ||
            !onCallBindingCurrent(onCallState, proof.onCall.binding)))
      )
        return null;

      const key = cardId.split(':')[1];
      if (!key || !schoolCareRatingKind(cardId)) return null;
      const name = schoolCareDeliveryReceiptName(agentId, key);
      const [receipt, schoolCurrent, caregiverCurrent] = await Promise.all([
        tx.get(store.doc('maintenanceCursors', name)),
        plan?.success
          ? firestoreWeeklyCareCurrent(tx, store, plan.data, now)
          : firestoreSchoolCareCurrent(tx, store, school),
        caregiver?.success
          ? firestoreCaregiverCoverageCurrent(tx, store, agentId, caregiver.data, now)
          : true,
      ]);
      const savedAt = decodeRecord<Date | undefined>(receipt.get('updatedAt'));
      return receipt.get('name') === name &&
        receipt.get('cursor') === message.id &&
        savedAt instanceof Date &&
        +savedAt === +binding.deliveredAt &&
        schoolCurrent &&
        caregiverCurrent
        ? cardId
        : null;
    }),
  );
  for (const id of rows) if (id) live.add(id);
  return live;
}

export function liveSchoolLeadRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  task: Records['tasks'],
  message: Records['messages'],
  binding: ScheduledCardRatings,
  selected: ReturnType<typeof scheduledRatingCards>,
) {
  const parts = message.parts;
  return liveSchoolRatingKeys(
    tx,
    store,
    agentId,
    leadScheduleId(task),
    message,
    binding,
    selected.map(({ cardId, index, kind }) => ({
      cardId,
      kind,
      contentRevision: Array.isArray(parts) ? revisionFor(parts[index]) : null,
    })),
  );
}

/** Verify a historical delivery against the binding saved with the visible card. */
export async function savedSchoolPublicationClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  cards: ReturnType<typeof scheduledRatingCards>,
): Promise<PulseDeliveryClaim[]> {
  const parts = message.parts;
  if (
    !message.taskId ||
    !(message.createdAt instanceof Date) ||
    !Array.isArray(parts) ||
    cards.length > 32
  )
    return [];
  const [taskDoc, bindingDoc] = await tx.getAll(
    store.doc('tasks', message.taskId),
    store.doc('pulseCardRatings', message.id),
  );
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc?.data());
  const binding = decodeRecord<ScheduledCardRatings | undefined>(bindingDoc?.data());
  if (!task || !binding) return [];
  return verifiedSchoolClaims(tx, store, agentId, message, cards, task, binding);
}

/** Called only after checking that the visible message belongs to this owner's chat. */
export async function savedSchoolLeadCostEvidence(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
) {
  if (
    task.status !== 'done' ||
    task.archivedAt ||
    !task.externalEventId ||
    !leadScheduleId(task) ||
    !Array.isArray(message.parts)
  )
    return null;
  const parts = message.parts;
  const cards = scheduledRatingCards('school-care-lead', parts, task.id);
  if (
    !cards.length ||
    cards.length > 32 ||
    cards.length !== parts.filter((part) => part?.type === 'data-card').length
  )
    return null;
  const binding = decodeRecord<ScheduledCardRatings | undefined>(
    (await tx.get(store.doc('pulseCardRatings', message.id))).data(),
  );
  if (
    binding?.source !== 'school-care-lead' ||
    typeof binding.schoolCarePublicationDigest !== 'string' ||
    !Array.isArray(binding.cards) ||
    binding.cards.length !== cards.length ||
    cards.some(({ cardId, index, available }, position) => {
      const saved = binding.cards[position];
      return (
        !available ||
        saved?.cardId !== cardId ||
        !saved.schoolLeadProof ||
        revisionFor(parts[index]) !== saved.schoolLeadProof.contentRevision
      );
    })
  )
    return null;
  const occurrenceId = task.externalEventId;
  const leadDays = ([14, 3] as const).find(
    (days) =>
      binding.schoolCarePublicationDigest ===
      schoolCarePublicationDigest(binding, occurrenceId, message.conversationId, days),
  );
  if (!leadDays) return null;
  const claims = await verifiedSchoolClaims(tx, store, agentId, message, cards, task, binding);
  return claims.length
    ? {
        taskId: task.id,
        occurrenceId,
        messageId: message.id,
        leadDays,
        cardKeys: claims.map(({ momentKey }) => momentKey),
      }
    : null;
}

async function verifiedSchoolClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  cards: ReturnType<typeof scheduledRatingCards>,
  task: Records['tasks'],
  binding: ScheduledCardRatings,
): Promise<PulseDeliveryClaim[]> {
  const parts = message.parts;
  if (
    !Array.isArray(parts) ||
    !(message.createdAt instanceof Date) ||
    task.id !== message.taskId ||
    task.agentId !== agentId ||
    task.status !== 'done' ||
    binding?.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.taskId !== task.id ||
    !(binding.deliveredAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(binding.cards) ||
    binding.cards.length > 32
  )
    return [];
  const weekly =
    binding.source === 'weekly-review' ? savedWeeklySchoolRatingRows(parts, task) : null;
  const rows =
    binding.source === 'school-care-lead' && leadScheduleId(task)
      ? cards.map(({ cardId, kind, index }) => ({
          cardId,
          kind,
          contentRevision: revisionFor(parts[index]),
        }))
      : (weekly?.rows ?? []);
  const candidates = rows.flatMap(({ cardId, kind, contentRevision }) => {
    const matches = binding.cards.filter((card) => card?.cardId === cardId);
    const proof = matches[0]?.schoolLeadProof;
    return matches.length === 1 &&
      proof?.cardId === cardId &&
      proof.school?.ownerId === agentId &&
      contentRevision &&
      proof.contentRevision === contentRevision
      ? [
          {
            cardId,
            kind,
            name: schoolCareDeliveryReceiptName(agentId, cardId.slice(cardId.indexOf(':') + 1)),
          },
        ]
      : [];
  });
  if (!candidates.length) return [];
  const receipts = await tx.getAll(
    ...candidates.map(({ name }) => store.doc('maintenanceCursors', name)),
  );
  return candidates.flatMap(({ cardId, kind, name }, index) => {
    const receipt = decodeRecord<Records['maintenanceCursors'] | undefined>(
      receipts[index]?.data(),
    );
    return receipt?.name === name &&
      receipt.cursor === message.id &&
      receipt.updatedAt instanceof Date &&
      +receipt.updatedAt === +message.createdAt
      ? [{ momentKey: cardId, kind, hasSavedNotice: true }]
      : [];
  });
}
