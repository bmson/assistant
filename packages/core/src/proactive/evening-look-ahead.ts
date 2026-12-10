import {
  type BriefingDelivery,
  EVENING_LOOK_AHEAD_LABEL,
  type ExecutionPersistence,
  eligibleEveningCommitment,
  eveningDelivery,
  nextCivilDay,
  type OwnerNoticeDecisionFenceInput,
  type OwnerNoticeDecisionFenceResult,
  ownerLocalDay,
  type Records,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { ownerDateTime, truncateAtBoundary } from '../owner-text.js';
import { type EveningCalendarReader, eveningCalendarCard } from './evening-calendar.js';
import type { HouseholdTravelReviewReader } from './household-travel-review.js';

const COMMITMENT_READ_LIMIT = 60;

export type EveningDeliveryReader = (
  agentId: string,
  now: Date,
  date: string,
) => Promise<BriefingDelivery[]>;

export async function runEveningLookAhead(
  deps: Pick<ExecutionPersistence, 'executionContext' | 'ownerContext'> & {
    calendarReader?: EveningCalendarReader;
    householdTravelReader?: HouseholdTravelReviewReader;
    deliveryReader?: EveningDeliveryReader;
    observationFence(agentId: string): Promise<string | null>;
    publish(input: OwnerNoticeDecisionFenceInput): Promise<OwnerNoticeDecisionFenceResult>;
  },
  task: Records['tasks'],
): Promise<string> {
  const { agentId } = task;
  const now = new Date();
  const trigger = task.trigger as {
    source?: string;
    payload?: { schedule?: string; scheduleId?: string; occurrenceId?: string };
  } | null;
  const payload = trigger?.payload;
  if (
    task.type !== 'scheduled' ||
    trigger?.source !== 'schedule' ||
    payload?.schedule !== TOMORROW_CHECK_SCHEDULE.name ||
    !payload.scheduleId ||
    !payload.occurrenceId ||
    task.externalEventId !== payload.occurrenceId
  )
    return 'evening: unavailable (invalid occurrence)';
  const prefix = `schedule:${payload.scheduleId}:`;
  if (!payload.occurrenceId.startsWith(prefix)) return 'evening: unavailable (invalid occurrence)';
  const occurrence = new Date(payload.occurrenceId.slice(prefix.length));
  if (!Number.isFinite(occurrence.getTime()) || occurrence > now)
    return 'evening: unavailable (invalid occurrence)';

  const owner = await deps.executionContext.getAgent(agentId);
  if (!owner) return 'evening: unavailable (owner)';
  const day = ownerLocalDay(owner.timezone, now);
  if (ownerLocalDay(owner.timezone, occurrence) !== day)
    return 'evening: unavailable (expired occurrence)';
  const tomorrow = nextCivilDay(day);
  const schedule = { scheduleId: payload.scheduleId, timeZone: owner.timezone, tomorrow };
  if (deps.calendarReader || deps.householdTravelReader) {
    try {
      const fence = await deps.observationFence(agentId);
      const [card, travel] = await Promise.all([
        deps.calendarReader
          ? eveningCalendarCard(deps.calendarReader, schedule, now, agentId).catch(() => null)
          : null,
        deps
          .householdTravelReader?.({
            agentId,
            timeZone: owner.timezone,
            now,
            slot: 'evening',
          })
          .catch(() => null),
      ]);
      const travelPart =
        travel && (await travel.stillCurrent().catch(() => false)) ? travel.part : null;
      if (card || travelPart)
        await deps.publish({
          agentId,
          taskId: task.id,
          now,
          observationFence: fence,
          evening: { ...schedule, calendar: true },
          suggestionSourceRefs: [],
          requiredSuggestionSourceRefs: [],
          securityIncidents: [],
          text: EVENING_LOOK_AHEAD_LABEL,
          extraParts: [...(card?.extraParts ?? []), ...(travelPart ? [travelPart] : [])],
        });
    } catch {
      // An unavailable provider read or write must not block the commitment pass.
    }
  }

  if (deps.deliveryReader) {
    try {
      const observationFence = await deps.observationFence(agentId);
      const rows = await deps.deliveryReader(agentId, now, tomorrow);
      const delivery = rows
        .filter((row) => eveningDelivery(row, tomorrow))
        .sort((a, b) => a.signalId.localeCompare(b.signalId))[0];
      if (delivery)
        await deps.publish({
          agentId,
          taskId: task.id,
          now,
          observationFence,
          evening: { ...schedule, delivery },
          suggestionSourceRefs: [],
          requiredSuggestionSourceRefs: [],
          securityIncidents: [],
          text: EVENING_LOOK_AHEAD_LABEL,
          extraParts: [
            {
              type: 'data-card',
              data: {
                kind: 'proactive-alert',
                id: `evening-delivery:${tomorrow}`,
                category: 'event',
                urgencyLabel: 'Rescheduled',
                title: 'Delivery moved to tomorrow',
                summary: 'Check whether someone can receive the delivery.',
                details: [
                  { label: 'Originally', value: delivery.previousDeliveryDate },
                  { label: 'Now', value: delivery.deliveryDate },
                ],
              },
            },
          ],
        });
    } catch {
      // Missing or withdrawn mail must not block independent evening findings.
    }
  }

  let observationFence: string | null;
  let rows: Records['commitments'][];
  try {
    observationFence = await deps.observationFence(agentId);
    rows = await deps.ownerContext.listOpenCommitments({
      agentId,
      now,
      limit: COMMITMENT_READ_LIMIT,
    });
  } catch {
    return 'evening: unavailable (commitment source)';
  }
  if (rows.length >= COMMITMENT_READ_LIMIT) return 'evening: unavailable (commitment coverage)';
  const candidates = rows
    .flatMap((row) =>
      row.agentId === agentId &&
      row.dueAt &&
      eligibleEveningCommitment(row, now, owner.timezone, tomorrow)
        ? [{ ...row, dueAt: row.dueAt }]
        : [],
    )
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.id.localeCompare(b.id));
  const candidate = candidates[0];
  if (!candidate) return 'evening: quiet';

  const dueAt = candidate.dueAt.toISOString();
  const result = await deps
    .publish({
      agentId,
      taskId: task.id,
      now,
      observationFence,
      evening: {
        ...schedule,
        commitment: candidate,
      },
      suggestionSourceRefs: [],
      requiredSuggestionSourceRefs: [],
      securityIncidents: [],
      text: EVENING_LOOK_AHEAD_LABEL,
      extraParts: [
        {
          type: 'data-card',
          data: {
            kind: 'proactive-alert',
            id: `evening-commitment:${candidate.id}:${tomorrow}`,
            category: 'commitment',
            urgencyLabel: 'Due tomorrow',
            title: truncateAtBoundary(candidate.title, 180),
            summary: truncateAtBoundary(candidate.nextAction, 240),
            dueAt,
            details: [{ label: 'Due', value: ownerDateTime(dueAt, owner.timezone, now) }],
          },
        },
      ],
    })
    .catch(() => null);
  if (!result) return 'evening: unavailable (publication unverified)';
  if (result.status === 'stale') return 'evening: unavailable (source changed)';
  return result.replayed ? 'evening: already saved' : 'evening: saved';
}
