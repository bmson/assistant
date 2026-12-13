import { createHash } from 'node:crypto';
import {
  CARE_LEAD_SCHEDULE,
  type ConfirmedCareFence,
  confirmedCareFence,
  isCareLeadSchedule,
  type Records,
  type SchoolCareAuthority,
  scheduledRatingCards,
  schoolCareDeliveryReceiptName,
  schoolCareLeadRatingKind,
  type WeeklyCarePlanFence,
  weeklyCarePlanFence,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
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
  expiresAt: Date;
};
export type SchoolLeadRatingProof = SchoolLeadRatingCandidate & { contentRevision: string };

function leadScheduleId(task: Records['tasks']) {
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

function revisionFor(raw: unknown) {
  const part = raw as {
    data?: {
      date?: unknown;
      timeZone?: unknown;
      sections?: {
        type?: unknown;
        title?: unknown;
        items?: { title?: unknown; detail?: unknown }[];
      }[];
    };
  } | null;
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
  const [item] = section.items;
  if (
    !item ||
    typeof item.title !== 'string' ||
    !item.title.trim() ||
    typeof item.detail !== 'string'
  )
    return null;
  return createHash('sha256')
    .update(JSON.stringify([part?.data?.date, part?.data?.timeZone, item.title, item.detail]))
    .digest('hex');
}

export function prepareSchoolLeadCardRatings(
  agentId: string,
  messageId: string,
  task: Records['tasks'],
  parts: readonly unknown[],
  deliveredAt: Date,
  candidates: readonly SchoolLeadRatingCandidate[],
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
  return {
    binding,
    parts: parts.map((part, index) => {
      if (!targets.has(index)) return part;
      const saved = part as { type: string; data: Record<string, unknown> };
      return { ...saved, data: { ...saved.data, pulseRatingAvailable: true } };
    }),
  };
}

export async function liveSchoolLeadRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  task: Records['tasks'],
  message: Records['messages'],
  binding: ScheduledCardRatings,
  selected: ReturnType<typeof scheduledRatingCards>,
) {
  const live = new Set<string>();
  const scheduleId = leadScheduleId(task);
  if (!scheduleId || selected.length > 32 || !Array.isArray(message.parts)) return live;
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
    !isCareLeadSchedule(row)
  )
    return live;
  const parts = message.parts;
  const now = store.now();
  const rows = await Promise.all(
    selected.map(async ({ cardId, index, kind }, position) => {
      const card = binding.cards[position];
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
        proof.contentRevision !== revisionFor(parts[index]) ||
        !(proof.expiresAt instanceof Date) ||
        !(proof.expiresAt > now) ||
        (kind === 'break-coverage' && !plan) ||
        (plan &&
          (!plan.success ||
            plan.data.ownerId !== agentId ||
            plan.data.childId !== school.childId ||
            plan.data.schoolRevision !== school.schoolRevision)) ||
        (caregiver && (!caregiver.success || caregiver.data.ownerId !== agentId))
      )
        return null;

      const key = cardId.split(':')[1];
      if (!key || !schoolCareLeadRatingKind(cardId)) return null;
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
