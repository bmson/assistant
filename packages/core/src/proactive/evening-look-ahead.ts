import {
  type BriefingDelivery,
  EVENING_LOOK_AHEAD_LABEL,
  type EveningActivityOutcome,
  type EveningCandidateKind,
  type EveningScheduleFence,
  type ExecutionPersistence,
  eligibleEveningCommitment,
  eveningDelivery,
  eveningScheduleIsCurrent,
  type HouseholdCalendarConsumerLink,
  nextCivilDay,
  type OwnerNoticeDecisionFenceInput,
  type OwnerNoticeDecisionFenceResult,
  ownerLocalDay,
  type Records,
  type SchoolDeadlinePublication,
  schoolDeadlineMomentKey,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { ownerDateTime, truncateAtBoundary } from '../owner-text.js';
import type { BriefingCalendarReader } from '../workflow/briefing.js';
import { calendarCivilBoundary } from '../workflow/calendar-read-window.js';
import type { WeeklyCareReader } from '../workflow/executor/care-read.js';
import {
  type EveningCalendarReader,
  type EveningSchoolCalendarReader,
  type EveningSchoolWeekReader,
  eveningCalendarCard,
  eveningConflictCards,
  eveningSchoolClosureCard,
} from './evening-calendar.js';
import { eveningCareCards } from './evening-care.js';
import {
  type EveningPriority,
  eveningPriority,
  selectEveningPriorities,
} from './evening-priority.js';
import type { HouseholdTravelReviewReader } from './household-travel-review.js';

const COMMITMENT_READ_LIMIT = 60;
const SCHOOL_DEADLINE_SECTION_LIMIT = 4;

type CandidateHold = 'section-limit' | 'source-changed' | null;

function eveningCandidates() {
  const kinds = new Map<EveningCandidateKind, Map<string, CandidateHold>>();
  return {
    note(kind: EveningCandidateKind, key: string, hold: CandidateHold = null) {
      const observations = kinds.get(kind) ?? new Map<string, CandidateHold>();
      observations.set(key, hold);
      kinds.set(kind, observations);
    },
    noteParts(kind: EveningCandidateKind, parts: readonly unknown[] = []) {
      for (const part of parts) {
        const id = (part as { data?: { id?: unknown } } | null)?.data?.id;
        if (typeof id === 'string') this.note(kind, id);
      }
    },
    remove(kind: EveningCandidateKind, key: string) {
      kinds.get(kind)?.delete(key);
    },
    removeLane(kind: EveningCandidateKind) {
      kinds.delete(kind);
    },
    counts(): EveningActivityOutcome['counts'] {
      return [...kinds].flatMap(([kind, observed]) =>
        observed.size
          ? [
              {
                kind,
                produced: observed.size,
                sectionLimitHeld: [...observed.values()].filter((hold) => hold === 'section-limit')
                  .length,
                sourceChangedHeld: [...observed.values()].filter(
                  (hold) => hold === 'source-changed',
                ).length,
              },
            ]
          : [],
      );
    },
  };
}

export type EveningDeliveryReader = (
  agentId: string,
  now: Date,
  date: string,
) => Promise<BriefingDelivery[]>;

type WeatherObservation = (
  excluded: ReadonlySet<string>,
  select: (candidates: readonly EveningPriority[]) => ReadonlySet<string>,
) => Promise<Pick<OwnerNoticeDecisionFenceInput, 'eveningWeather' | 'extraParts'> | null>;

type EveningLookAheadDependencies = Pick<
  ExecutionPersistence,
  'executionContext' | 'ownerContext'
> & {
  calendarReader?: EveningCalendarReader;
  householdTravelReader?: HouseholdTravelReviewReader;
  schoolCalendarReader?: EveningSchoolCalendarReader;
  schoolWeekReader?: EveningSchoolWeekReader;
  deliveryReader?: EveningDeliveryReader;
  composed?: {
    readSchedule: (agentId: string, name: string) => Promise<Records['schedules'] | null>;
    prepareWeather: () => Promise<WeatherObservation | null>;
    readCalendar?: BriefingCalendarReader;
    householdCalendarLink?: HouseholdCalendarConsumerLink;
    readCare?: WeeklyCareReader;
    readSchoolDeadlines?: (
      schedule: EveningScheduleFence,
      now: Date,
    ) => Promise<SchoolDeadlinePublication | null>;
  };
  recordActivity?: (outcome: EveningActivityOutcome) => void;
  observationFence(agentId: string): Promise<string | null>;
  publish(input: OwnerNoticeDecisionFenceInput): Promise<OwnerNoticeDecisionFenceResult>;
};

async function readEveningTravel(
  deps: EveningLookAheadDependencies,
  agentId: string,
  timeZone: string,
  now: Date,
) {
  return deps
    .householdTravelReader?.({ agentId, timeZone, now, slot: 'evening' })
    .catch(() => null);
}

async function publishComposedEvening(
  deps: EveningLookAheadDependencies,
  task: Records['tasks'],
  schedule: EveningScheduleFence,
  startedAt: Date,
  observationFence: string | null,
  observed: OwnerNoticeDecisionFenceInput[],
  candidates?: ReturnType<typeof eveningCandidates>,
): Promise<string> {
  const { agentId } = task;
  const weather = await deps.composed?.prepareWeather().catch(() => null);
  const excludedWeather = new Set<string>();
  let commitment = observed.find(({ evening }) => evening?.commitment);
  let mail = observed.find(({ evening }) => evening?.delivery);
  let skipCalendar = false;
  const eligibleDeadlines = await deps.composed
    ?.readSchoolDeadlines?.(schedule, startedAt)
    .catch(() => null);
  for (const [index, { ingestId }] of (eligibleDeadlines?.items ?? []).entries())
    candidates?.note(
      'school-form-deadline',
      ingestId,
      index < SCHOOL_DEADLINE_SECTION_LIMIT ? null : 'section-limit',
    );
  let deadlines = eligibleDeadlines
    ? {
        ...eligibleDeadlines,
        items: eligibleDeadlines.items.slice(0, SCHOOL_DEADLINE_SECTION_LIMIT),
      }
    : null;
  const record = (outcome: EveningActivityOutcome['outcome']) => {
    const counts = candidates?.counts();
    if (
      !counts?.length ||
      (outcome === 'held-only' && !counts.some((row) => row.sourceChangedHeld))
    )
      return;
    deps.recordActivity?.({
      outcome,
      counts,
      targetDay: schedule.tomorrow,
      privacyGeneration: observationFence,
    });
  };
  const quiet = () => {
    record('held-only');
    return 'evening: no verified findings';
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const calendar = await (!skipCalendar && deps.calendarReader
      ? eveningCalendarCard(deps.calendarReader, schedule, startedAt, agentId).catch(() => null)
      : null);
    const school = await (deps.schoolCalendarReader && deps.schoolWeekReader
      ? eveningSchoolClosureCard(
          deps.schoolCalendarReader,
          deps.schoolWeekReader,
          schedule,
          agentId,
        ).catch(() => null)
      : null);
    const overlaps = await (deps.composed?.readCalendar
      ? eveningConflictCards(deps.composed.readCalendar, schedule, agentId).catch(() => [])
      : []);
    const care = await (deps.composed?.readCare
      ? eveningCareCards(deps.composed.readCare, schedule, agentId).catch(() => [])
      : []);
    const selectPickupsAndRain = (rain: readonly EveningPriority[]) => {
      const now = new Date();
      const pickups = care.flatMap(({ part, pickup }) =>
        pickup === undefined
          ? []
          : [eveningPriority('school-day-change', part.data.id, new Date(pickup), now)],
      );
      return selectEveningPriorities([...pickups, ...rain]);
    };
    let selected = selectPickupsAndRain([]);
    let rainPriorities: readonly EveningPriority[] = [];
    const readRain = () =>
      weather?.(excludedWeather, (priorities) => {
        rainPriorities = priorities;
        selected = selectPickupsAndRain(priorities);
        return selected;
      }).catch(() => null);
    const deadlineCards = (deadlines?.items ?? []).map((item) => ({
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        id: `evening-school-deadline:${item.ingestId}`,
        publishedMomentKey: schoolDeadlineMomentKey(item, 'evening'),
        category: 'event',
        urgencyLabel: 'Due tomorrow',
        title: 'School form due tomorrow',
        summary: truncateAtBoundary(item.cutoff.formName, 160),
        details: [{ label: 'Due date', value: item.cutoff.iso }],
      },
    }));
    const travel = await readEveningTravel(deps, agentId, schedule.timeZone, startedAt);
    const primaryParts = [commitment, calendar, school, mail].flatMap(
      (finding) => finding?.extraParts ?? [],
    );
    const hasOtherFindings =
      primaryParts.length + overlaps.length + care.length + deadlineCards.length > 0 ||
      Boolean(travel);
    let rain = hasOtherFindings ? null : await readRain();
    if (!hasOtherFindings && !rain?.extraParts?.length) return quiet();
    // The evening must independently earn its delivery. Issuing the optional link
    // reads saved permissions only. The signed-in owner opens it to compare times.
    const start = calendarCivilBoundary(schedule.tomorrow, schedule.timeZone);
    const end = calendarCivilBoundary(nextCivilDay(schedule.tomorrow), schedule.timeZone);
    const readLink = deps.composed?.householdCalendarLink;
    const canReadLink = readLink && start !== undefined && end !== undefined && start < end;
    const link = canReadLink
      ? await readLink({
          agentId,
          use: 'briefing',
          compareWork: true,
          timeMin: new Date(start).toISOString(),
          timeMax: new Date(end).toISOString(),
        }).catch(() => null)
      : null;
    // Calendar, venue authorization and forecast freshness can change while resolving other findings.
    if (hasOtherFindings || canReadLink) rain = await readRain();
    const currentTravel =
      travel && (await travel.stillCurrent().catch(() => false)) ? travel : null;
    if (travel && !currentTravel)
      candidates?.note('conference-heads-up', travel.part.data.id, 'source-changed');
    const travelPart = currentTravel?.part;
    const careParts = care.flatMap(({ part, pickup }) =>
      pickup === undefined || selected.has(part.data.id) ? [part] : [],
    );
    const parts = [
      ...primaryParts,
      ...(rain?.extraParts ?? []),
      ...overlaps,
      ...(travelPart ? [travelPart] : []),
      ...careParts,
      ...deadlineCards,
    ];
    if (!parts.length) return quiet();
    candidates?.noteParts('evening-calendar', calendar?.extraParts);
    candidates?.noteParts('evening-school-closure', school?.extraParts);
    candidates?.noteParts('evening-calendar-conflict', overlaps);
    candidates?.noteParts('evening-care', careParts);
    for (const { part, pickup } of care)
      if (pickup !== undefined && !selected.has(part.data.id))
        candidates?.note('evening-care', part.data.id, 'section-limit');
    for (const { key } of rainPriorities)
      if (!selected.has(key)) candidates?.note('weather-impact', key, 'section-limit');
    if (travelPart) candidates?.note('conference-heads-up', travelPart.data.id);
    for (const id of rain?.eveningWeather?.occurrences ?? [])
      candidates?.note('weather-impact', id);
    if (link)
      parts.push({
        type: 'data-card',
        data: {
          kind: 'briefing',
          id: `evening-household-review:${schedule.tomorrow}`,
          date: schedule.tomorrow,
          timeZone: schedule.timeZone,
          lead: 'Check tomorrow’s Work and shared calendar busy times to plan household coverage.',
          sections: [],
          householdCalendarLink: link,
        },
      });
    const result = await deps.publish({
      agentId,
      taskId: task.id,
      now: new Date(),
      observationFence,
      evening: {
        ...schedule,
        combined: true,
        commitment: commitment?.evening?.commitment,
        calendar: calendar ? true : undefined,
        delivery: mail?.evening?.delivery,
      },
      eveningWeather: rain?.eveningWeather,
      ...(currentTravel && {
        eveningTravelRating: { cardId: currentTravel.part.data.id, grantId: currentTravel.grantId },
      }),
      schoolDeadlines: deadlines ?? undefined,
      suggestionSourceRefs: [],
      requiredSuggestionSourceRefs: [],
      securityIncidents: [],
      text: EVENING_LOOK_AHEAD_LABEL,
      extraParts: parts,
    });
    if (result.status === 'posted') {
      if (!result.replayed) record('saved');
      return result.replayed ? 'evening: already saved' : 'evening: saved';
    }
    const sourceChanges = result.eveningSourceChanges;
    if (sourceChanges?.commitment && commitment?.evening?.commitment)
      candidates?.note('evening-commitment', commitment.evening.commitment.id, 'source-changed');
    for (const key of sourceChanges?.deliveryKeys ?? [])
      candidates?.note('evening-delivery', key, 'source-changed');
    for (const id of sourceChanges?.schoolDeadlineIds ?? [])
      candidates?.note('school-form-deadline', id, 'source-changed');
    for (const id of sourceChanges?.weatherOccurrences ?? [])
      candidates?.note('weather-impact', id, 'source-changed');
    let changed = false;
    if (result.inactiveEveningCommitment && commitment) {
      if (!sourceChanges?.commitment) candidates?.removeLane('evening-commitment');
      commitment = undefined;
      changed = true;
    }
    if (result.inactiveEveningCalendar && calendar) {
      candidates?.removeLane('evening-calendar');
      skipCalendar = true;
      changed = true;
    }
    const deliveryKey = mail?.evening?.delivery?.momentKey;
    if (deliveryKey && result.inactiveDeliveryKeys?.includes(deliveryKey)) {
      if (!sourceChanges?.deliveryKeys?.includes(deliveryKey))
        candidates?.removeLane('evening-delivery');
      mail = undefined;
      changed = true;
    }
    if (result.inactiveWeatherOccurrences?.length) {
      for (const id of result.inactiveWeatherOccurrences) {
        if (!sourceChanges?.weatherOccurrences?.includes(id))
          candidates?.remove('weather-impact', id);
        excludedWeather.add(id);
      }
      changed = true;
    }
    if (deadlines && result.inactiveSchoolDeadlineIds?.length) {
      const inactive = new Set(result.inactiveSchoolDeadlineIds);
      for (const id of inactive)
        if (!sourceChanges?.schoolDeadlineIds?.includes(id))
          candidates?.remove('school-form-deadline', id);
      const items = deadlines.items.filter(({ ingestId }) => !inactive.has(ingestId));
      changed ||= items.length !== deadlines.items.length;
      deadlines = items.length ? { ...deadlines, items } : null;
    }
    if (!changed) return 'evening: unavailable (publication authority changed)';
  }
  return 'evening: unavailable (source changed repeatedly)';
}

export async function runEveningLookAhead(
  deps: EveningLookAheadDependencies,
  task: Records['tasks'],
): Promise<string> {
  const { agentId } = task;
  const now = new Date();
  const trigger = task.trigger as {
    source?: string;
    payload?: {
      schedule?: string;
      scheduleId?: string;
      occurrenceId?: string;
      eveningCron?: string;
    };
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
  const schedule = {
    scheduleId: payload.scheduleId,
    cron: payload.eveningCron,
    timeZone: owner.timezone,
    tomorrow,
  };
  if (
    deps.composed &&
    !eveningScheduleIsCurrent(
      schedule,
      agentId,
      owner.timezone,
      now,
      (await deps.composed.readSchedule(agentId, TOMORROW_CHECK_SCHEDULE.name)) ?? undefined,
    )
  )
    return 'evening: unavailable (schedule changed)';
  const observations: OwnerNoticeDecisionFenceInput[] = [];
  const activity = deps.composed && deps.recordActivity ? eveningCandidates() : undefined;
  const composedFence = deps.composed ? await deps.observationFence(agentId) : null;
  const finish = (summary: string) =>
    deps.composed
      ? publishComposedEvening(deps, task, schedule, now, composedFence, observations, activity)
      : summary;
  const emit = async (input: OwnerNoticeDecisionFenceInput) => {
    if (!deps.composed) return deps.publish(input);
    observations.push(input);
    return null;
  };
  if ((deps.calendarReader || deps.householdTravelReader) && !deps.composed) {
    try {
      const fence = await deps.observationFence(agentId);
      const card = deps.calendarReader
        ? await eveningCalendarCard(deps.calendarReader, schedule, now, agentId).catch(() => null)
        : null;
      const travel = await readEveningTravel(deps, agentId, schedule.timeZone, now);
      const travelPart =
        travel && (await travel.stillCurrent().catch(() => false)) ? travel.part : null;
      if (card || travelPart)
        await emit({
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
      const eligible = rows
        .filter((row) => eveningDelivery(row, tomorrow))
        .sort((a, b) => a.signalId.localeCompare(b.signalId));
      const delivery = eligible[0];
      for (const row of eligible)
        activity?.note(
          'evening-delivery',
          row.momentKey,
          row.momentKey === delivery?.momentKey ? null : 'section-limit',
        );
      if (delivery)
        await emit({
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
    return finish('evening: unavailable (commitment source)');
  }
  if (rows.length >= COMMITMENT_READ_LIMIT)
    return finish('evening: unavailable (commitment coverage)');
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
  for (const [index, row] of candidates.entries())
    activity?.note('evening-commitment', row.id, index === 0 ? null : 'section-limit');
  if (!candidate) return finish('evening: quiet');

  const dueAt = candidate.dueAt.toISOString();
  const result = await emit({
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
          commitmentAction: {
            id: candidate.id,
            dueAt,
            expectedUpdatedAt: candidate.updatedAt.toISOString(),
          },
          title: truncateAtBoundary(candidate.title, 180),
          summary: truncateAtBoundary(candidate.nextAction, 240),
          dueAt,
          details: [{ label: 'Due', value: ownerDateTime(dueAt, owner.timezone, now) }],
        },
      },
    ],
  }).catch(() => null);
  if (!result) return finish('evening: unavailable (publication unverified)');
  if (result.status === 'stale') return 'evening: unavailable (source changed)';
  return result.replayed ? 'evening: already saved' : 'evening: saved';
}
