import {
  isWeeklyRenewalMomentKey,
  isWeeklyReviewSchedule,
  type Records,
  renewalFact,
  renewalFactRevision,
  savedWeeklyReviewEvidence,
  weeklyRenewalGrantKey,
  weeklyRenewalGrantRevision,
  weeklyRenewalMomentKey,
  weeklyRenewalRatingKind,
  weeklyRenewalReceiptName,
  weeklyRenewalSectionTitle,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { readFirestoreRenewalSource } from './signals.js';
import { decodeRecord, type InstallationStore } from './store.js';

export type WeeklyRenewalRatingSource = {
  signalId: string;
  sourceId: string;
  revision: string;
};

type WeeklyGrant = { scheduleId: string; revision: string };
export type WeeklyRenewalRatingPublication = {
  task: Records['tasks'];
  grant: WeeklyGrant;
  rows: readonly { cardId: string; source: WeeklyRenewalRatingSource }[];
};

type RenewalRow = {
  title?: unknown;
  detail?: unknown;
  source?: { href?: unknown };
  weeklyRenewalRatingId?: unknown;
};
type WeekPart = {
  type?: unknown;
  data?: {
    id?: unknown;
    kind?: unknown;
    sections?: { title?: unknown; items?: RenewalRow[] }[];
  };
};

function weeklyRenewalSection(parts: readonly unknown[], task: Records['tasks']) {
  if (task.parentTaskId || task.conversationId) return null;
  const evidence = savedWeeklyReviewEvidence(parts, task);
  if (!evidence?.renewalKeys.length) return null;
  const cards = parts as readonly (WeekPart | null)[];
  const partIndex = cards.findIndex(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      part.data.id === evidence.publicationKey,
  );
  const part = cards[partIndex];
  const sections = part?.data?.sections;
  if (!Array.isArray(sections)) return null;
  const sectionIndex = sections.findIndex(
    (section) => section?.title === weeklyRenewalSectionTitle,
  );
  if (sectionIndex < 0) return null;
  const rows = sections[sectionIndex]?.items;
  if (!part || !part.data || !Array.isArray(rows)) return null;
  return { evidence, part, partIndex, sections, sectionIndex, rows };
}

export function prepareWeeklyRenewalCardRatings(
  agentId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  publication: WeeklyRenewalRatingPublication,
) {
  const { task, grant, rows } = publication;
  if (task.agentId !== agentId || !weeklyRenewalGrantRevision(grant.revision)) return null;
  const section = weeklyRenewalSection(parts, task);
  if (!section || rows.length !== section.evidence.renewalKeys.length) return null;
  if (rows.some(({ cardId }, index) => section.evidence.renewalKeys[index] !== cardId)) return null;
  const binding: ScheduledCardRatings = {
    source: 'weekly-renewal',
    agentId,
    messageId,
    taskId: task.id,
    deliveredAt,
    weeklyRenewalGrant: grant,
    cards: rows.map(({ cardId, source }) => ({
      cardId,
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
      weeklyRenewalSource: source,
    })),
  };
  const ratedSection = {
    ...section.sections[section.sectionIndex],
    items: section.rows.map((row, i) => ({
      ...row,
      weeklyRenewalRatingId: section.evidence.renewalKeys[i],
    })),
  };
  return {
    binding,
    parts: parts.map((part, i) =>
      i === section.partIndex
        ? {
            ...section.part,
            data: {
              ...section.part.data,
              sections: section.sections.map((item, index) =>
                index === section.sectionIndex ? ratedSection : item,
              ),
            },
          }
        : part,
    ),
  };
}

export function savedWeeklyRenewalRatingCards(parts: unknown, task: Records['tasks']) {
  if (!Array.isArray(parts)) return null;
  const section = weeklyRenewalSection(parts, task);
  if (!section) return null;
  const { evidence, rows, sections } = section;
  const markers = sections.flatMap((section) =>
    Array.isArray(section?.items)
      ? section.items.flatMap((row) =>
          row?.weeklyRenewalRatingId == null ? [] : [row.weeklyRenewalRatingId],
        )
      : [],
  );
  if (
    markers.length !== evidence.renewalKeys.length ||
    rows.some((row, i) => row?.weeklyRenewalRatingId !== evidence.renewalKeys[i]) ||
    (parts as (WeekPart | null)[]).some((part) => isWeeklyRenewalMomentKey(part?.data?.id))
  )
    return null;
  return {
    evidence,
    cards: evidence.renewalKeys.map((cardId, index) => ({
      cardId,
      kind: weeklyRenewalRatingKind,
      row: rows[index],
    })),
  };
}

export async function liveWeeklyRenewalRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  binding: ScheduledCardRatings,
  selected: NonNullable<ReturnType<typeof savedWeeklyRenewalRatingCards>>,
) {
  const live = new Set<string>();
  const { agentId, messageId, deliveredAt, weeklyRenewalGrant: grant } = binding;
  if (
    !grant ||
    typeof grant.scheduleId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(grant.scheduleId) ||
    !weeklyRenewalGrantRevision(grant.revision) ||
    (selected.evidence.kind === 'weekly-review' &&
      selected.evidence.scheduleId !== grant.scheduleId)
  )
    return live;
  const grantKey = weeklyRenewalGrantKey(agentId, grant.scheduleId);
  const [erasure, scheduleDoc, grantDoc] = await tx.getAll(
    store.doc('privacyErasureJobs', agentId),
    store.doc('schedules', grant.scheduleId),
    store.doc('maintenanceCursors', grantKey),
  );
  const schedule = decodeRecord<Records['schedules'] | undefined>(scheduleDoc?.data());
  if (
    (erasure?.exists &&
      (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))) ||
    schedule?.id !== grant.scheduleId ||
    schedule.agentId !== agentId ||
    !schedule.enabled ||
    !isWeeklyReviewSchedule(schedule) ||
    !grantDoc ||
    grantDoc.get('name') !== grantKey ||
    grantDoc.get('cursor') !== grant.revision
  )
    return live;

  const checks = await Promise.all(
    selected.cards.map(async ({ cardId, row }, index) => {
      const entry = binding.cards[index];
      const proof = entry?.weeklyRenewalSource;
      if (
        !entry ||
        !proof ||
        entry.cardId !== cardId ||
        !/^[a-f0-9]{64}$/.test(proof.signalId) ||
        typeof proof.sourceId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,256}$/.test(proof.sourceId) ||
        !/^[a-f0-9]{64}$/.test(proof.revision)
      )
        return null;
      const receiptName = weeklyRenewalReceiptName(agentId, cardId);
      const [receiptDoc, signalDoc] = await tx.getAll(
        store.doc('maintenanceCursors', receiptName),
        store.doc('signals', proof.signalId),
      );
      const receipt = decodeRecord<Records['maintenanceCursors'] | undefined>(receiptDoc?.data());
      const parsed = renewalFact.safeParse(decodeRecord(signalDoc?.data()));
      if (
        receipt?.name !== receiptName ||
        receipt.cursor !== messageId ||
        !(receipt.updatedAt instanceof Date) ||
        +receipt.updatedAt !== +deliveredAt ||
        !parsed.success
      )
        return null;
      const fact = parsed.data;
      if (
        fact.agentId !== agentId ||
        fact.id !== proof.signalId ||
        fact.sourceRefs[0].id !== proof.sourceId ||
        fact.renewalDate === null ||
        fact.validFrom > deliveredAt.toISOString() ||
        fact.validTo !== null ||
        fact.supersededBy !== null ||
        renewalFactRevision(fact) !== proof.revision
      )
        return null;
      const source = await readFirestoreRenewalSource(store, agentId, proof.sourceId, tx);
      return source?.issuer === fact.issuer &&
        weeklyRenewalMomentKey(agentId, {
          ...fact,
          signalId: proof.signalId,
          sourceId: proof.sourceId,
          providerMessageId: source.providerMessageId,
          revision: proof.revision,
          renewalDate: fact.renewalDate,
        }) === cardId &&
        row?.title === `${fact.issuer} · ${fact.subscriptionReference}` &&
        row.detail === `Renews on ${fact.renewalDate}, in three days.` &&
        row.source?.href === `https://mail.google.com/mail/u/0/#all/${source.providerMessageId}`
        ? cardId
        : null;
    }),
  );
  for (const cardId of checks) if (cardId) live.add(cardId);
  return live;
}
