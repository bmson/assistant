import {
  briefingMessageKey,
  isScheduledMorningStackActivityTask,
  savedBriefingMatches,
  scheduledBriefingIdentity,
} from './briefing.js';
import type { CostEvidence } from './cost-evidence.js';
import { hasEveningCommitmentCheck } from './evening-look-ahead.js';
import { newsDigestKind, newsDigestMomentKey, savedMorningNewsSection } from './news-briefing.js';
import { isWatchdogOutageDeliveryKey, WATCHDOG_OUTAGE_TEXT } from './notification-delivery.js';
import { savedMorningStackParts } from './notifications.js';
import { morningCalendarBirthdayKey, morningCalendarBirthdayKind } from './occasion-reminders.js';
import { isCombinedEveningRatingMessageId, schoolCareRatingKind } from './pulse-card-rating.js';
import {
  hasPulseNoticeCard,
  type PulseDeliveryClaim,
  pulseNoticeMessageId,
} from './pulse-deliveries.js';
import { scheduledSuggestionKinds } from './pulse-plan-review-dismissals.js';
import type { Records } from './records.js';
import { isMonthlyRenewalRatingCardId, monthlyRenewalRatingKind } from './renewal-schedule.js';
import { isEveningSchoolDeadlineKey } from './school-deadline-reminder.js';
import { isMorningSuggestionKind, suggestionUuid } from './suggestions.js';
import {
  isWeeklyRenewalMomentKey,
  isWeeklyVehicleServiceKey,
  vehicleServiceKind,
  weeklyLogisticsKindForKey,
} from './weekly-review.js';

export const briefingCostReadLimit = 100;
export const briefingCostMessageReadLimit = 2_000;
export const briefingModelNotDispatched = 'briefing-model-not-dispatched-v1';

const eveningNoModelDispatchPart = 'data-evening-no-model-dispatch';

export function eveningNoModelDispatchWitness(taskId: string, occurrenceId: string) {
  return { type: eveningNoModelDispatchPart, data: { taskId, occurrenceId } };
}

export function eveningNoModelDispatchEvidence(
  parts: unknown,
  taskId: string,
  occurrenceId: string | null,
): 'verified' | 'missing' | 'conflicting' {
  if (!Array.isArray(parts)) return 'missing';
  const witnesses = parts.filter((part) => part?.type === eveningNoModelDispatchPart);
  if (witnesses.length === 0) return 'missing';
  return witnesses.length === 1 &&
    occurrenceId &&
    witnesses[0].data?.taskId === taskId &&
    witnesses[0].data?.occurrenceId === occurrenceId
    ? 'verified'
    : 'conflicting';
}

const renewalNoModelDispatchPart = 'data-renewal-no-model-dispatch';

export function renewalNoModelDispatchWitness(taskId: string, occurrenceId: string) {
  return { type: renewalNoModelDispatchPart, data: { taskId, occurrenceId } };
}

export function renewalNoModelDispatchEvidence(
  parts: unknown,
  taskId: string,
  occurrenceId: string,
): 'verified' | 'missing' | 'conflicting' {
  if (!Array.isArray(parts)) return 'missing';
  const witnesses = parts.filter((part) => part?.type === renewalNoModelDispatchPart);
  if (witnesses.length === 0) return 'missing';
  return witnesses.length === 1 &&
    witnesses[0].data?.taskId === taskId &&
    witnesses[0].data?.occurrenceId === occurrenceId
    ? 'verified'
    : 'conflicting';
}

export interface ProactiveCostPublication {
  kind:
    | 'morning-briefing'
    | 'evening-look-ahead'
    | 'evening-weather'
    | 'scheduled-reminder'
    | 'pulse-execution'
    | 'calendar-reconnect'
    | 'weekly-review'
    | 'weekly-renewal-lead'
    | 'school-care-lead'
    | 'renewal'
    | 'application-confirmation-result'
    | 'curiosity';
  publicationKey: string;
  messageId: string;
  taskId: string;
  cardKeys: string[];
  /** Occurrence keys verified against this Morning publication. Only an independent delivery claim can add a card to the cost denominator. */
  verifiedMorningKeys?: string[];
  /** Separate saved notices verified against the same scheduled school care job. */
  verifiedSchoolLeadDays?: readonly (14 | 3)[];
  /** Suggestion keys independently bound to this publication, never inferred from alert IDs. */
  verifiedMorningProposals?: string[];
  /** A single verified scheduled Pulse winner. Still requires its own saved delivery claim. */
  verifiedPulseKind?: string;
  noModelDispatch: boolean;
  modelCallObserved?: true;
  conflictingModelDispatch?: true;
  canonicalPublication: boolean;
  taskDone: boolean;
  costEvidenceUnavailable?: true;
  events: { id: string; reservationId: string | null; usd: string; evidence: CostEvidence }[];
  attempts: { id: string; status: string; attemptStartedAt: Date | null }[];
}

export type PublicationModelCostEvidence = Pick<
  ProactiveCostPublication,
  | 'taskDone'
  | 'noModelDispatch'
  | 'modelCallObserved'
  | 'conflictingModelDispatch'
  | 'costEvidenceUnavailable'
  | 'events'
  | 'attempts'
>;

export const recoveryPublicationKinds = ['sweep-recovery', 'watchdog-outage'] as const;
type RecoveryPublicationKind = (typeof recoveryPublicationKinds)[number];

export function isRecoveryPublicationKind(kind: string): kind is RecoveryPublicationKind {
  return kind === 'sweep-recovery' || kind === 'watchdog-outage';
}

export type RecoveryCostPublication = Omit<ProactiveCostPublication, 'kind' | 'taskId'> & {
  kind: RecoveryPublicationKind;
  taskId: null;
  catchUpCounts?: CatchUpCandidateCounts;
};
export type GeneratedMailCardCostPublication = Omit<
  ProactiveCostPublication,
  'kind' | 'taskId' | 'messageId'
> & {
  kind: 'generated-email-card';
  taskId: null;
  messageId: null;
  cardId: string;
};
export type LeaveByCostPublication = Omit<RecoveryCostPublication, 'kind'> & {
  kind: 'leave-by';
};

const leaveByWitnessPart = 'data-leave-by-no-model-dispatch';

export function leaveByNoModelDispatchWitness(momentKey: string, publishedAt: Date) {
  return { type: leaveByWitnessPart, data: { momentKey, publishedAtMs: +publishedAt } };
}

// A historical taskless notice is still a delivery. Absence of a model ledger
// entry alone cannot establish how the original alert was composed.
export function hasLeaveByNoModelDispatchWitness(
  parts: unknown,
  momentKey: string,
  publishedAt: Date,
) {
  if (!Array.isArray(parts)) return false;
  const rows = parts.filter((part) => part?.type === leaveByWitnessPart);
  return (
    rows.length === 1 &&
    rows[0].data?.momentKey === momentKey &&
    rows[0].data?.publishedAtMs === +publishedAt
  );
}

export type CommitmentClosureCostPublication = Omit<RecoveryCostPublication, 'kind'> & {
  kind: 'commitment-closed';
};

export type ProactivePublishingCostEvidence =
  | CommitmentClosureCostPublication
  | LeaveByCostPublication
  | ProactiveCostPublication
  | RecoveryCostPublication
  | GeneratedMailCardCostPublication;

const catchUpCountsPart = 'data-catch-up-candidate-counts';
// The scanner reads at most 500 emails and 512 retained Calendar observations.
const catchUpCandidateReadLimit = 500 + 512;
export const catchUpDigestLimit = 6;
export const catchUpNoAdditionalMail =
  'I found no additional booking changes or important mail in the records I checked.';

export interface CatchUpCandidateCounts {
  candidates: number;
  saved: number;
  alreadyReported: number;
  calendarOverlap: number;
  sameMailThread: number;
  digestLimit: number;
}

export function catchUpCandidateWitness(
  momentKey: string,
  publishedAt: Date,
  counts: CatchUpCandidateCounts,
) {
  return { type: catchUpCountsPart, data: { momentKey, publishedAtMs: +publishedAt, counts } };
}

function readCatchUpCandidateCounts(
  parts: unknown[],
  momentKey: string,
  publishedAt: Date,
  text: string | null,
): CatchUpCandidateCounts | undefined {
  const witnesses = parts.filter(
    (
      part,
    ): part is {
      type: string;
      data?: {
        momentKey?: unknown;
        publishedAtMs?: unknown;
        counts?: CatchUpCandidateCounts;
      };
    } => !!part && typeof part === 'object' && 'type' in part && part.type === catchUpCountsPart,
  );
  if (witnesses.length !== 1) return;
  const data = witnesses[0]?.data;
  if (data?.momentKey !== momentKey || data.publishedAtMs !== +publishedAt) return;
  const counts = data.counts;
  if (!counts || typeof counts !== 'object') return;
  const { candidates, saved, alreadyReported, calendarOverlap, sameMailThread, digestLimit } =
    counts;
  if (
    ![candidates, saved, alreadyReported, calendarOverlap, sameMailThread, digestLimit].every(
      (count) => Number.isSafeInteger(count) && count >= 0 && count <= catchUpCandidateReadLimit,
    ) ||
    !candidates ||
    saved > catchUpDigestLimit ||
    (digestLimit > 0 && saved !== catchUpDigestLimit) ||
    candidates !== saved + alreadyReported + calendarOverlap + sameMailThread + digestLimit ||
    typeof text !== 'string' ||
    text.split('\n').filter((line) => line.startsWith('- ')).length !== saved
  )
    return;
  if (!saved) {
    // A thread hold requires a selected first item. A Calendar overlap can be
    // the only other hold when its corresponding change was already reported.
    const prose = parts.filter(
      (part): part is { type: 'text'; text?: unknown } =>
        !!part && typeof part === 'object' && 'type' in part && part.type === 'text',
    );
    if (
      !alreadyReported ||
      sameMailThread ||
      !text.startsWith('While I was away\n') ||
      !text.endsWith(`\n${catchUpNoAdditionalMail}`) ||
      prose.length !== 1 ||
      prose[0]?.text !== text
    )
      return;
  }
  return { candidates, saved, alreadyReported, calendarOverlap, sameMailThread, digestLimit };
}

const recoveryNoModelDispatchPart = 'data-recovery-no-model-dispatch';

export function recoveryNoModelDispatchWitness(kind: RecoveryPublicationKind, momentKey: string) {
  return { type: recoveryNoModelDispatchPart, data: { kind, momentKey } };
}

/** Used with a visible message in a verified owner chat, read with its ledger claim. */
export function recoveryCostPublication(
  agentId: string,
  moment: Pick<Records['proactiveMoments'], 'agentId' | 'kind' | 'momentKey' | 'deliveredAt'>,
  message: Pick<Records['messages'], 'id' | 'createdAt' | 'taskId' | 'parts' | 'text'>,
): RecoveryCostPublication | null {
  const { kind, momentKey } = moment;
  if (
    moment.agentId !== agentId ||
    !isRecoveryPublicationKind(kind) ||
    message.id !== pulseNoticeMessageId(agentId, momentKey) ||
    message.taskId != null ||
    +message.createdAt !== +moment.deliveredAt ||
    !Array.isArray(message.parts)
  )
    return null;
  if (
    kind === 'sweep-recovery'
      ? !/^sweep-recovery:\d{1,16}$/.test(momentKey) ||
        !hasPulseNoticeCard(message.parts, momentKey)
      : !isWatchdogOutageDeliveryKey(momentKey) ||
        !Object.values(WATCHDOG_OUTAGE_TEXT).some((text) => text === message.text)
  )
    return null;
  const witnesses = message.parts.filter((part) => part?.type === recoveryNoModelDispatchPart);
  const catchUpCounts =
    kind === 'sweep-recovery'
      ? readCatchUpCandidateCounts(message.parts, momentKey, moment.deliveredAt, message.text)
      : undefined;
  return {
    kind,
    publicationKey: momentKey,
    messageId: message.id,
    taskId: null,
    ...(catchUpCounts ? { catchUpCounts } : {}),
    cardKeys: [],
    canonicalPublication: true,
    taskDone: true,
    noModelDispatch:
      witnesses.length === 1 &&
      witnesses[0]?.data?.kind === kind &&
      witnesses[0]?.data?.momentKey === momentKey,
    events: [],
    attempts: [],
  };
}

export type BriefingCostPublication = ProactiveCostPublication & {
  kind:
    | 'morning-briefing'
    | 'evening-look-ahead'
    | 'evening-weather'
    | 'weekly-review'
    | 'weekly-renewal-lead'
    | 'school-care-lead';
};

export type ReadBriefingCostPublications = (
  agentId: string,
  asOf: Date,
) => Promise<BriefingCostPublication[]>;

type BriefingTask = Pick<
  Records['tasks'],
  | 'id'
  | 'agentId'
  | 'trigger'
  | 'createdAt'
  | 'type'
  | 'status'
  | 'trust'
  | 'externalEventId'
  | 'parentTaskId'
>;
type BriefingMessage = Pick<
  Records['messages'],
  'id' | 'role' | 'origin' | 'parts' | 'taskId' | 'hiddenAt' | 'channelMessageId'
>;

function isMorningProposalKind(kind: string) {
  return isMorningSuggestionKind(kind) || Object.hasOwn(scheduledSuggestionKinds, kind);
}

/** The repositories read the owned message and its publishing task from one snapshot. */
export function briefingCostPublication(
  message: BriefingMessage,
  task: BriefingTask,
  agentId: string,
): Omit<BriefingCostPublication, 'events' | 'attempts'> | null {
  if (
    message.hiddenAt ||
    task.agentId !== agentId ||
    message.taskId !== task.id ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    task.type !== 'scheduled' ||
    !Array.isArray(message.parts)
  )
    return null;

  const cards = message.parts.flatMap((part) =>
    part?.type === 'data-card' && part.data ? [part.data] : [],
  ) as { kind?: string; id?: string; modelDispatch?: string }[];
  const envelopes = cards.filter((card) => card.kind === 'briefing');
  const morning = envelopes.some((card) => card.id === `briefing-${task.id}`);
  const morningKey = briefingMessageKey(task.id);
  const eveningPrefix = ['evening-look-ahead', 'combined', agentId, ''].join(':');
  const eveningKey = [message.channelMessageId, message.id].find((key) => {
    if (!key?.startsWith(eveningPrefix)) return false;
    const day = key.slice(eveningPrefix.length);
    const date = new Date(day + 'T00:00:00.000Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
  });
  const base = {
    messageId: message.id,
    taskId: task.id,
    cardKeys: [
      ...new Set(
        cards.flatMap(({ kind, id }) =>
          kind === 'proactive-alert' &&
          typeof id === 'string' &&
          id &&
          !isMorningProposalKind(id.split(':', 1)[0] ?? '') &&
          !id.startsWith(`${newsDigestKind}:`)
            ? [id]
            : [],
        ),
      ),
    ],
    taskDone: task.status === 'done',
  };
  if (morning && scheduledBriefingIdentity(task) && savedBriefingMatches(message, task.id)) {
    const ranked = savedMorningStackParts(message.parts, task.id);
    // Only the adjacent ranked slice can establish a Calendar delivery.
    // A repeated ID elsewhere in the message makes that child ambiguous.
    const calendarKeys = new Set(
      ranked?.cards.flatMap(({ id, category, title, birthdaySource }) => {
        if (cards.filter((card) => card.id === id).length !== 1) return [];
        if (
          category === 'calendar' &&
          typeof title === 'string' &&
          title.trim() &&
          /^morning-calendar:[a-f0-9]{64}$/u.test(id)
        )
          return [id];
        const { calendarId, eventId, start } = birthdaySource ?? {};
        return category === 'occasion' &&
          typeof calendarId === 'string' &&
          calendarId.trim() &&
          typeof eventId === 'string' &&
          eventId.trim() &&
          typeof start === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(start) &&
          id === morningCalendarBirthdayKey({ calendarId, eventId, start })
          ? [id]
          : [];
      }),
    );
    const canonicalPublication =
      message.id === morningKey || message.channelMessageId === morningKey;
    const news =
      canonicalPublication && isScheduledMorningStackActivityTask(task)
        ? savedMorningNewsSection(message.parts, task.id)
        : null;
    const cardKeys = base.cardKeys.filter(
      (key) =>
        (!key.startsWith('morning-calendar:') &&
          !key.startsWith(`${morningCalendarBirthdayKind}:`)) ||
        calendarKeys.has(key),
    );
    if (news) cardKeys.push(news.cardId);
    // A second envelope makes a no-call witness ambiguous in either order.
    // Preserve any metered retry as a partial amount.
    const noCallWitness = envelopes.some(
      (card) => card.modelDispatch === briefingModelNotDispatched,
    );
    return {
      ...base,
      cardKeys,
      kind: 'morning-briefing',
      publicationKey: morningKey,
      canonicalPublication,
      noModelDispatch: envelopes.length === 1 && noCallWitness,
      ...(envelopes.length > 1 && noCallWitness ? { conflictingModelDispatch: true as const } : {}),
    };
  }
  if (eveningKey && cards.length && hasEveningCommitmentCheck(task))
    return {
      ...base,
      // Weather and school deadlines require their own saved occurrence receipts.
      // Never expose the school card's ingest ID as a publication key.
      cardKeys: base.cardKeys.filter(
        (key) =>
          !key.startsWith('weather-impact:evening:') &&
          !key.startsWith('evening-school-deadline:') &&
          !key.startsWith('school-form-deadline:'),
      ),
      kind: 'evening-look-ahead',
      publicationKey: eveningKey,
      canonicalPublication: true,
      noModelDispatch: false,
    };
  return null;
}

const publicationOnlyCardKinds = {
  'morning-briefing': ['morning-calendar', morningCalendarBirthdayKind],
  'evening-look-ahead': [
    'evening-calendar',
    'evening-calendar-conflict',
    'evening-care',
    'evening-commitment',
    'evening-delivery',
    'evening-school-closure',
    'conference-heads-up',
  ],
} as const;

export function savedScheduledCardClaims(
  publications: readonly ProactivePublishingCostEvidence[],
): PulseDeliveryClaim[] {
  return publications.flatMap((publication) => {
    const { kind, taskId, cardKeys, canonicalPublication, publicationKey, messageId } = publication;
    if (!canonicalPublication) return [];
    if (kind === 'renewal')
      return publication.taskDone &&
        /^renewal:digest:[0-9]{4}-(?:0[1-9]|1[0-2])$/u.test(publicationKey)
        ? cardKeys.filter(isMonthlyRenewalRatingCardId).map((momentKey) => ({
            kind: monthlyRenewalRatingKind,
            momentKey,
            hasSavedNotice: true,
          }))
        : [];
    if (kind === 'weekly-review' || kind === 'weekly-renewal-lead')
      return cardKeys.flatMap<PulseDeliveryClaim>((momentKey) => {
        const childKind = isWeeklyRenewalMomentKey(momentKey)
          ? 'weekly-renewal-reminder'
          : kind === 'weekly-review'
            ? isWeeklyVehicleServiceKey(momentKey)
              ? vehicleServiceKind
              : (weeklyLogisticsKindForKey(momentKey) ?? schoolCareRatingKind(momentKey))
            : undefined;
        return childKind ? [{ kind: childKind, momentKey, hasSavedNotice: true }] : [];
      });
    if (kind === 'evening-weather')
      return cardKeys.flatMap<PulseDeliveryClaim>((momentKey) =>
        isEveningWeatherPublicationKey(momentKey)
          ? [{ kind: 'weather-impact', momentKey, hasSavedNotice: true }]
          : [],
      );
    if (kind !== 'morning-briefing' && kind !== 'evening-look-ahead') return [];
    return cardKeys.flatMap((momentKey) => {
      const separator = momentKey.indexOf(':');
      if (separator < 0 || separator === momentKey.length - 1) return [];
      const cardKind = momentKey.slice(0, separator);
      if (isMorningProposalKind(cardKind))
        return kind === 'morning-briefing' &&
          messageId === publicationKey &&
          messageId === briefingMessageKey(taskId) &&
          suggestionUuid.test(momentKey.slice(separator + 1)) &&
          publication.verifiedMorningProposals?.includes(momentKey)
          ? [{ kind: cardKind, momentKey, hasSavedNotice: true }]
          : [];
      if (cardKind === 'school-form-deadline')
        return kind === 'evening-look-ahead' &&
          messageId === publicationKey &&
          isCombinedEveningRatingMessageId(messageId) &&
          isEveningSchoolDeadlineKey(momentKey)
          ? [{ kind: cardKind, momentKey, hasSavedNotice: true }]
          : [];
      if (cardKind === 'weather-impact')
        return kind === 'evening-look-ahead' && isEveningWeatherPublicationKey(momentKey)
          ? [{ kind: cardKind, momentKey, hasSavedNotice: true }]
          : [];
      if (cardKind === newsDigestKind)
        return kind === 'morning-briefing' && momentKey === newsDigestMomentKey(taskId)
          ? [{ kind: newsDigestKind, momentKey, hasSavedNotice: true }]
          : [];
      return publicationOnlyCardKinds[kind].some((allowed) => allowed === cardKind)
        ? [{ kind: cardKind, momentKey, hasSavedNotice: true }]
        : [];
    });
  });
}

function isEveningWeatherPublicationKey(key: string): boolean {
  return /^weather-impact:evening:\d{4}-\d{2}-\d{2}:[a-f0-9]{64}$/.test(key);
}

export function savedScheduledPublicationClaims(
  publications: readonly ProactivePublishingCostEvidence[],
): PulseDeliveryClaim[] {
  return [
    ...publications.flatMap<PulseDeliveryClaim>((publication) => {
      const { kind, publicationKey, canonicalPublication } = publication;
      if (!canonicalPublication || kind === 'generated-email-card') return [];
      if (kind === 'school-care-lead') {
        // A single task can publish both lead times. Count a saved notice
        // once per lead time, independently of the number of cards inside.
        const days = publication.verifiedSchoolLeadDays ?? [];
        if (new Set(days).size !== days.length || days.some((day) => day !== 14 && day !== 3))
          return [];
        return days.map((day) => ({
          kind,
          momentKey: `${publicationKey}:${day}`,
          hasSavedNotice: true,
        }));
      }
      return [{ kind, momentKey: publicationKey, hasSavedNotice: true }];
    }),
    ...savedScheduledCardClaims(publications),
  ];
}
