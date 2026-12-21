import { createHash } from 'node:crypto';
import {
  defaultWeatherSchedule,
  type EveningActivityOutcome,
  type EveningWeatherEvidence,
  type ExecutionContextRepository,
  enabledWeatherSchedule,
  isBuiltInTomorrowCheck,
  type OwnerNoticeRepository,
  type ScheduleRepository,
  type StandaloneWeatherRetry,
  TOMORROW_CHECK_SCHEDULE,
  WEATHER_IMPACT_EVENING_SCHEDULE,
} from '@assistant/persistence';
import {
  type EveningPriority,
  eveningPriority,
  rankEveningPriorities,
} from '../proactive/evening-priority.js';
import { bookingMailTitle } from './booking-disclosure.js';
import { type BriefingCard, type BriefingListItem, briefingMarkdown } from './briefing-card.js';
import { canonicalEventIdentity } from './calendar-occurrence-identity.js';
import {
  type OutdoorCalendarEvent,
  type OutdoorCalendarReader,
  type OutdoorVenueDependencies,
  outdoorForecastEvents,
  outdoorForecastNotes,
} from './outdoor-event-weather.js';
import { zonedParts } from './schedule-time.js';
import { rainMeetsThreshold, type VenueRainEstimate } from './venue-rain.js';

export type WeatherImpactPhase = 'evening' | 'morning';

export interface WeatherImpactItem extends BriefingListItem {
  weatherImpact: VenueRainEstimate & { occurrence: string; phase: WeatherImpactPhase };
}

type CalendarWindow = Parameters<OutdoorCalendarReader>[0];
type Projection = Awaited<ReturnType<typeof outdoorForecastNotes>>;

function targetDay(phase: WeatherImpactPhase, now: Date, zone: string): string {
  const today = zonedParts(zone, now).date;
  if (phase === 'morning') return today;
  const day = new Date(`${today}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

function currentEventFacts(event: OutdoorCalendarEvent): string {
  return JSON.stringify([
    event.status,
    Date.parse(event.start),
    Date.parse(event.end),
    event.summary,
    event.description,
    event.location,
    event.allDay,
  ]);
}

export function weatherImpactOccurrence(event: OutdoorCalendarEvent): string {
  const identity = canonicalEventIdentity(event);
  return identity ? createHash('sha256').update(identity).digest('hex') : '';
}

export function weatherImpactEligible(
  event: OutdoorCalendarEvent,
  phase: WeatherImpactPhase,
  time: Date,
  zone: string,
): boolean {
  const start = new Date(event.start);
  return (
    event.status === 'confirmed' &&
    !bookingMailTitle(event.summary) &&
    !event.allDay &&
    +start > +time &&
    canonicalEventIdentity(event) !== undefined &&
    zonedParts(zone, start).date === targetDay(phase, time, zone)
  );
}

/** Match the fresh calendar occurrence before projecting authorized saved-venue evidence. */
export async function currentWeatherImpact(
  reader: OutdoorCalendarReader,
  project: Projection,
  window: CalendarWindow,
  phase: WeatherImpactPhase,
  now: () => Date,
  zone: string,
): Promise<{
  items: WeatherImpactItem[];
  evidence: EveningWeatherEvidence[];
  projection: Awaited<ReturnType<Projection>>;
}> {
  const observed = await project();
  if (
    !observed.visible.some(
      ({ rain }) => rain && rainMeetsThreshold(rain.rainyMembers, rain.memberCount),
    )
  )
    return { items: [], evidence: [], projection: observed };
  const current = await reader(window).catch(() => null);
  const checked = await project();
  if (!current?.complete) return { items: [], evidence: [], projection: checked };
  const active = new Map<string, Set<string>>();
  const currentTime = now();
  for (const event of current.events) {
    const identity = canonicalEventIdentity(event);
    if (!identity) continue;
    const facts = active.get(identity) ?? new Set<string>();
    facts.add(currentEventFacts(event));
    active.set(identity, facts);
  }
  const shown = new Set<string>();
  const items: WeatherImpactItem[] = [];
  const evidence: EveningWeatherEvidence[] = [];
  for (const { event, source, rain, rainEvidence } of checked.visible) {
    const identity = canonicalEventIdentity(source);
    const facts = identity ? active.get(identity) : undefined;
    if (
      !identity ||
      shown.has(identity) ||
      facts?.size !== 1 ||
      !facts.has(currentEventFacts(source)) ||
      !rain ||
      !rainMeetsThreshold(rain.rainyMembers, rain.memberCount) ||
      !weatherImpactEligible(source, phase, currentTime, zone) ||
      !weatherImpactEligible(source, phase, now(), zone)
    )
      continue;
    shown.add(identity);
    const localHour = new Intl.DateTimeFormat('en-US', {
      timeZone: rain.timeZone,
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(rain.intervalStart));
    const chance = Math.round((rain.rainyMembers * 100) / rain.memberCount);
    const occurrence = weatherImpactOccurrence(source);
    if (rainEvidence) evidence.push({ occurrence, ...rainEvidence });
    items.push({
      title: event.summary,
      detail: `${localHour} at ${event.location ?? 'the confirmed venue'}. Check the organizer’s rain plan.`,
      meta: `Estimated ${chance}% chance of rain from forecast runs`,
      weatherImpact: {
        ...rain,
        occurrence,
        phase,
      },
    });
  }
  return { items, evidence, projection: checked };
}

type EveningWeatherDependencies = {
  executionContext: Pick<ExecutionContextRepository, 'getAgent'>;
  schedules: Pick<ScheduleRepository, 'getByName'>;
  notices: Required<
    Pick<
      OwnerNoticeRepository,
      'observationFence' | 'readBriefingPublication' | 'postWithDecisionFence'
    >
  >;
  outdoorCalendarReader?: OutdoorCalendarReader;
  outdoorVenue?: OutdoorVenueDependencies;
};

type WeatherTask = { id: string; agentId: string; trigger: unknown };

export async function prepareEveningWeather(
  deps: EveningWeatherDependencies,
  task: WeatherTask,
  origin: 'd5' | 'look-ahead',
  handOffDefault = false,
  now = () => new Date(),
) {
  const { agentId, id: taskId } = task;
  const agent = await deps.executionContext.getAgent(agentId);
  if (!agent) throw new Error('Weather impact owner is unavailable');
  const reader = deps.outdoorCalendarReader;
  if (!reader) return 'Weather impact: outdoor forecast access unavailable';
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: {
      schedule?: unknown;
      job?: unknown;
      scheduleId?: unknown;
      occurrenceId?: unknown;
      eveningCron?: string;
    };
  } | null;
  const payload = trigger?.payload;
  const dedicated = origin === 'd5';
  const schedule = WEATHER_IMPACT_EVENING_SCHEDULE;
  if (
    trigger?.source !== 'schedule' ||
    payload?.schedule !== (dedicated ? schedule.name : TOMORROW_CHECK_SCHEDULE.name) ||
    payload.job !== (dedicated ? schedule.taskTemplate.job : undefined) ||
    typeof payload.scheduleId !== 'string' ||
    typeof payload.occurrenceId !== 'string' ||
    payload.occurrenceId !== trigger.externalEventId
  )
    return 'Weather impact: no evening occurrence';
  const prefix = `schedule:${payload.scheduleId}:`;
  if (!payload.occurrenceId.startsWith(prefix)) return 'Weather impact: invalid occurrence';
  const due = new Date(payload.occurrenceId.slice(prefix.length));
  const time = now();
  if (
    !Number.isFinite(+due) ||
    +due > +time ||
    payload.occurrenceId !== prefix + due.toISOString() ||
    zonedParts(agent.timezone, due).date !== zonedParts(agent.timezone, time).date
  )
    return 'Weather impact: evening occurrence expired';
  const activeWeather = await deps.schedules.getByName(agentId, schedule.name);
  if (
    !enabledWeatherSchedule(activeWeather) ||
    (dedicated
      ? activeWeather.id !== payload.scheduleId
      : !defaultWeatherSchedule(activeWeather) ||
        (payload.eveningCron ?? TOMORROW_CHECK_SCHEDULE.cron) !== activeWeather.cron)
  )
    return 'Weather impact: evening schedule unavailable';
  if (dedicated && handOffDefault && defaultWeatherSchedule(activeWeather)) {
    const lookAhead = await deps.schedules.getByName(agentId, TOMORROW_CHECK_SCHEDULE.name);
    if (
      lookAhead?.enabled &&
      lookAhead.cron === activeWeather.cron &&
      isBuiltInTomorrowCheck(lookAhead.name, lookAhead.taskTemplate)
    )
      return 'Weather impact: covered by the Evening look-ahead schedule';
  }
  const observationFence = await deps.notices.observationFence(agentId);
  const window = { agentId, timeMin: time, timeMax: new Date(+time + 72 * 3600_000) };
  const source = await reader(window).catch(() => null);
  if (!source?.complete) return 'Weather impact: outdoor calendar unavailable';
  const eligible = (event: OutdoorCalendarEvent) =>
    weatherImpactEligible(event, 'evening', time, agent.timezone);
  const events = outdoorForecastEvents(source.events, time).filter(eligible);
  if (!events.length) return 'Weather impact: no qualifying outdoor events';
  const project = await outdoorForecastNotes(events, agentId, agent.timezone, deps.outdoorVenue, {
    eligible,
    only: true,
  });
  const scheduleId = payload.scheduleId;
  return async (
    skipped: ReadonlySet<string>,
    select?: (candidates: readonly EveningPriority[]) => ReadonlySet<string>,
  ) => {
    const { items, evidence } = await currentWeatherImpact(
      reader,
      project,
      window,
      'evening',
      now,
      agent.timezone,
    );
    const eligibleEvidence = evidence.filter(({ occurrence }) => !skipped.has(occurrence));
    const projectedAt = now();
    const priorities = eligibleEvidence.map(({ occurrence, eventStartsAt }) =>
      eveningPriority('weather-impact', occurrence, new Date(eventStartsAt), projectedAt),
    );
    // Combined reviews rank rain alongside pickups. Only the dedicated selector
    // can attest how many rain occurrences competed for its own seven slots.
    const { selected, overflow } = select
      ? { selected: select(priorities), overflow: undefined }
      : rankEveningPriorities(priorities);
    const selectedEvidence = eligibleEvidence.filter(({ occurrence }) => selected.has(occurrence));
    const authorized = new Set(selectedEvidence.map(({ occurrence }) => occurrence));
    const remaining = items.filter(({ weatherImpact }) => authorized.has(weatherImpact.occurrence));
    if (
      !remaining.length ||
      zonedParts(agent.timezone, now()).date !== zonedParts(agent.timezone, due).date
    )
      return null;

    const lead = 'Rain may affect tomorrow’s outdoor plans.';
    const card: BriefingCard = {
      kind: 'briefing',
      id: `briefing-${taskId}`,
      date: new Intl.DateTimeFormat('en-US', {
        timeZone: agent.timezone,
        weekday: 'long',
        month: 'short',
        day: 'numeric',
      }).format(time),
      timeZone: agent.timezone,
      lead,
      sections: [{ type: 'attention', title: 'Weather impact tomorrow', items: remaining }],
    };
    const occurrences = remaining.map(({ weatherImpact }) => weatherImpact.occurrence);
    const exactStandaloneProjection =
      dedicated &&
      overflow !== undefined &&
      selectedEvidence.length === selected.size &&
      occurrences.length === selected.size &&
      new Set(occurrences).size === selected.size;
    return {
      agentId,
      taskId,
      deduplicateBriefing: true,
      eveningWeather: {
        scheduleId,
        weatherScheduleId: activeWeather.id,
        weatherCron: activeWeather.cron,
        tomorrow: targetDay('evening', time, agent.timezone),
        timeZone: agent.timezone,
        occurrences,
        evidence: selectedEvidence,
        ...(exactStandaloneProjection ? { standaloneOverflow: overflow } : {}),
      },
      text: briefingMarkdown(lead, card.sections),
      extraParts: [{ type: 'data-card', data: card }],
      observationFence,
      now: now(),
      suggestionSourceRefs: [],
      requiredSuggestionSourceRefs: [],
      securityIncidents: [],
    } satisfies import('@assistant/persistence').OwnerNoticeDecisionFenceInput;
  };
}

export async function runWeatherImpactEvening(
  deps: EveningWeatherDependencies,
  task: WeatherTask,
  handOffDefault = false,
  recordHold?: (activity: EveningActivityOutcome) => void,
): Promise<string> {
  const saved = await deps.notices.readBriefingPublication(task.agentId, task.id);
  if (saved) return 'Weather impact: evening heads-up already saved';
  const prepare = await prepareEveningWeather(deps, task, 'd5', handOffDefault);
  if (typeof prepare === 'string') return prepare;
  const skipped = new Set<string>();
  let standaloneRetry: StandaloneWeatherRetry | null | undefined;
  while (true) {
    const input = await prepare(skipped);
    if (!input) return 'Weather impact: no current evening rain estimate to publish';
    const result = await deps.notices.postWithDecisionFence(
      standaloneRetry !== undefined
        ? { ...input, eveningWeather: { ...input.eveningWeather, standaloneRetry } }
        : input,
    );
    if (result.status === 'posted' && result.messageId)
      return 'Weather impact: evening heads-up saved';
    if (result.status !== 'stale' || !result.inactiveWeatherOccurrences?.length)
      throw new Error('Weather impact heads-up could not be verified');
    // A duplicate can force another projection without witnessing a source change.
    if (result.standaloneWeatherRetry !== undefined)
      standaloneRetry = result.standaloneWeatherRetry;
    for (const occurrence of result.inactiveWeatherOccurrences) skipped.add(occurrence);
    if (input.eveningWeather.occurrences.every((occurrence) => skipped.has(occurrence))) {
      if (result.standaloneWeatherHold) recordHold?.(result.standaloneWeatherHold);
      return 'Weather impact: evening publication already saved or no longer eligible';
    }
  }
}
