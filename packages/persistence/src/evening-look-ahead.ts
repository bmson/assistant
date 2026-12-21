import { savedBriefingMatches } from './briefing.js';
import type { BriefingDelivery } from './briefing-delivery.js';
import { commitmentIsActive } from './commitment-maintenance.js';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
} from './google-calendar-connection.js';
import { ownerLocalDay } from './nudge-policy.js';
import {
  isOwnerContextFixtureConversationMetadata,
  isOwnerContextFixtureMessageSource,
} from './owner-context.js';
import type { Records } from './records.js';

import { TOMORROW_CHECK_SCHEDULE, WEATHER_IMPACT_EVENING_SCHEDULE } from './schedules.js';

export const EVENING_LOOK_AHEAD_LABEL = 'Evening look-ahead';
export const EVENING_OPTIONAL_FINDINGS_LIMIT = 7;

export function isBuiltInTomorrowCheck(name: unknown, template: unknown): boolean {
  if (name !== TOMORROW_CHECK_SCHEDULE.name || !template || typeof template !== 'object')
    return false;
  const row = template as Record<string, unknown>;
  const builtIn = TOMORROW_CHECK_SCHEDULE.taskTemplate;
  return (
    Object.keys(row).length === Object.keys(builtIn).length &&
    row.type === builtIn.type &&
    row.budgetUsdLimit === builtIn.budgetUsdLimit &&
    row.instruction === builtIn.instruction
  );
}

export function hasEveningCommitmentCheck(
  task: Pick<Records['tasks'], 'type' | 'trigger' | 'trust' | 'externalEventId' | 'parentTaskId'>,
): boolean {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: {
      schedule?: unknown;
      scheduleId?: unknown;
      occurrenceId?: unknown;
      job?: unknown;
      instruction?: unknown;
      eveningCommitmentCheck?: unknown;
    };
  } | null;
  const payload = trigger?.payload;
  return (
    task.type === 'scheduled' &&
    task.trust === 'assistant' &&
    !task.parentTaskId &&
    trigger?.source === 'schedule' &&
    typeof task.externalEventId === 'string' &&
    typeof payload?.scheduleId === 'string' &&
    task.externalEventId.startsWith(`schedule:${payload.scheduleId}:`) &&
    task.externalEventId === trigger.externalEventId &&
    task.externalEventId === payload.occurrenceId &&
    payload.schedule === TOMORROW_CHECK_SCHEDULE.name &&
    payload.job === undefined &&
    (payload.eveningCommitmentCheck === true ||
      (payload.eveningCommitmentCheck === undefined &&
        payload.instruction === TOMORROW_CHECK_SCHEDULE.taskTemplate.instruction))
  );
}

export function nextCivilDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export type EveningCommitment = Pick<
  Records['commitments'],
  | 'id'
  | 'agentId'
  | 'conversationId'
  | 'sourceMessageId'
  | 'sourceOccurrenceKey'
  | 'kind'
  | 'dueAt'
  | 'title'
  | 'nextAction'
  | 'status'
  | 'resolvedAt'
  | 'snoozedUntil'
>;

export function eveningSourceIds(row: EveningCommitment): string[] {
  const prefix = `v1:${row.agentId}:${row.conversationId}:${row.kind}:`;
  if (!row.sourceMessageId || !row.sourceOccurrenceKey?.startsWith(prefix)) return [];
  const ids = row.sourceOccurrenceKey.slice(prefix.length).split(',');
  return ids.length <= 12 &&
    new Set(ids).size === ids.length &&
    ids.includes(row.sourceMessageId) &&
    ids.every((id) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    ? ids
    : [];
}

export function eligibleEveningCommitment(
  row: EveningCommitment,
  now: Date,
  timeZone: string,
  tomorrow: string,
): boolean {
  return (
    row.kind === 'promise' &&
    row.status !== 'stale' &&
    commitmentIsActive(row, now) &&
    (!row.snoozedUntil || row.snoozedUntil <= now) &&
    row.dueAt instanceof Date &&
    Number.isFinite(row.dueAt.getTime()) &&
    ownerLocalDay(timeZone, row.dueAt) === tomorrow &&
    typeof row.title === 'string' &&
    Boolean(row.title.trim()) &&
    typeof row.nextAction === 'string' &&
    Boolean(row.nextAction.trim()) &&
    eveningSourceIds(row).length > 0
  );
}

export interface EveningScheduleFence {
  scheduleId: string;
  cron?: string;
  timeZone: string;
  tomorrow: string;
}

export interface WeatherEvidenceFence {
  occurrences: readonly string[];
  evidence: readonly EveningWeatherEvidence[];
}

export interface MorningWeatherFence extends WeatherEvidenceFence {
  day: string;
  timeZone: string;
}

export interface EveningWeatherFence extends EveningScheduleFence, WeatherEvidenceFence {
  weatherScheduleId: string;
  weatherCron: string;
  /** Transient occurrence hashes below the dedicated briefing's limit, for checking prior claims. */
  standaloneOverflow?: readonly string[];
  /** In-memory receipt from the preceding source check, never saved with the notice. */
  standaloneRetry?: StandaloneWeatherRetry | null;
}

export interface StandaloneWeatherRetry {
  readonly taskId: string;
  readonly occurrences: readonly string[];
}

export interface OutdoorCalendarAuthority {
  connectionId: string;
  accountSubject: string;
  accountEmail: string;
  revision: string;
  calendarId: string;
  purpose: string;
}

export interface EveningWeatherEvidence {
  occurrence: string;
  calendar: OutdoorCalendarAuthority;
  venueId: string;
  venueRevision: string;
  forecastExpiresAt: number;
  eventStartsAt: number;
}

export function inactiveWeatherEvidence(
  fence: WeatherEvidenceFence,
  ownerId: string,
  state: GoogleCalendarConnectionState | null,
  venues: ReadonlyMap<string, string>,
  now: Date,
): string[] {
  const evidence = new Map(fence.evidence.map((item) => [item.occurrence, item]));
  return fence.occurrences.filter((id) => {
    const item = evidence.get(id);
    const authority = item?.calendar;
    const connection = state?.connection;
    return !(
      item &&
      authority &&
      state?.ownerId === ownerId &&
      connection?.status === 'connected' &&
      connection.id === authority.connectionId &&
      connection.account.subject === authority.accountSubject &&
      connection.account.email.toLowerCase() === authority.accountEmail &&
      connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) &&
      state.household?.revision === authority.revision &&
      state.household.choices.some(
        ({ id, purpose }) => id === authority.calendarId && purpose === authority.purpose,
      ) &&
      venues.get(item.venueId) === item.venueRevision &&
      now.getTime() <= item.forecastExpiresAt &&
      now.getTime() < item.eventStartsAt
    );
  });
}

export function eveningWeatherMomentKey(date: string, occurrence: string): string {
  return `weather-impact:evening:${date}:${occurrence}`;
}

// A custom D5 cadence can leave several tasks in one evening. The ordinary
// timer yields one. Bound historical lookup and keep weather quiet if truncated.
export const EVENING_WEATHER_RECEIPT_TASK_LIMIT = 96;

export function eveningWeatherTaskRange(fence: EveningWeatherFence, now: Date) {
  const prefix = `schedule:${fence.weatherScheduleId}:`;
  // Covers the owner's local day even on a fall DST transition. The task
  // witness below excludes any immediately adjacent owner-local date.
  return {
    first: prefix + new Date(+now - 30 * 3600_000).toISOString(),
    last: prefix + now.toISOString(),
  };
}

export function sameEveningWeatherTask(
  task: Pick<Records['tasks'], 'agentId' | 'type' | 'trust' | 'externalEventId' | 'trigger'>,
  agentId: string,
  fence: Pick<EveningWeatherFence, 'weatherScheduleId' | 'timeZone' | 'tomorrow'>,
  now: Date,
): boolean {
  const externalId = task.externalEventId;
  const prefix = `schedule:${fence.weatherScheduleId}:`;
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; schedule?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  if (
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    !externalId?.startsWith(prefix) ||
    trigger?.source !== 'schedule' ||
    trigger.externalEventId !== externalId ||
    trigger.payload?.occurrenceId !== externalId ||
    trigger.payload.scheduleId !== fence.weatherScheduleId ||
    trigger.payload.schedule !== WEATHER_IMPACT_EVENING_SCHEDULE.name ||
    trigger.payload.job !== WEATHER_IMPACT_EVENING_SCHEDULE.taskTemplate.job
  )
    return false;
  const due = new Date(externalId.slice(prefix.length));
  return (
    Number.isFinite(+due) &&
    due <= now &&
    prefix + due.toISOString() === externalId &&
    nextCivilDay(ownerLocalDay(fence.timeZone, due)) === fence.tomorrow
  );
}

export function savedEveningWeatherOccurrences(
  taskId: string,
  message: Pick<Records['messages'], 'role' | 'origin' | 'parts' | 'taskId' | 'hiddenAt'>,
): string[] {
  if (message.hiddenAt != null || !savedBriefingMatches(message, taskId)) return [];
  const occurrences = new Set<string>();
  for (const part of message.parts as unknown[]) {
    const envelope = part as {
      type?: unknown;
      data?: { id?: unknown; kind?: unknown; sections?: unknown };
    } | null;
    if (
      envelope?.type !== 'data-card' ||
      envelope.data?.kind !== 'briefing' ||
      envelope.data.id !== `briefing-${taskId}` ||
      !Array.isArray(envelope.data.sections)
    )
      continue;
    for (const section of envelope.data.sections) {
      if (
        section?.type !== 'attention' ||
        section.title !== 'Weather impact tomorrow' ||
        !Array.isArray(section.items)
      )
        continue;
      for (const item of section.items) {
        const evidence = item?.weatherImpact;
        if (evidence?.phase === 'evening' && typeof evidence.occurrence === 'string')
          occurrences.add(evidence.occurrence);
      }
    }
  }
  return [...occurrences];
}

export function enabledWeatherSchedule(
  schedule: Records['schedules'] | null | undefined,
): schedule is Records['schedules'] {
  const template = schedule?.taskTemplate as Record<string, unknown> | null | undefined;
  const definition = WEATHER_IMPACT_EVENING_SCHEDULE;
  return (
    schedule?.enabled === true &&
    schedule.name === definition.name &&
    template?.type === definition.taskTemplate.type &&
    template?.job === definition.taskTemplate.job
  );
}

export function defaultWeatherSchedule(schedule: Records['schedules']): boolean {
  const definition = WEATHER_IMPACT_EVENING_SCHEDULE;
  const template = schedule.taskTemplate as Record<string, unknown> | null;
  return (
    schedule.cron === definition.cron &&
    template !== null &&
    Object.keys(template).length === Object.keys(definition.taskTemplate).length &&
    template.budgetUsdLimit === definition.taskTemplate.budgetUsdLimit
  );
}

export function eveningWeatherScheduleIsCurrent(
  fence: EveningWeatherFence,
  agentId: string,
  timeZone: string,
  now: Date,
  weather: Records['schedules'] | undefined,
  lookAhead?: Records['schedules'],
): boolean {
  return (
    timeZone === fence.timeZone &&
    nextCivilDay(ownerLocalDay(timeZone, now)) === fence.tomorrow &&
    enabledWeatherSchedule(weather) &&
    weather.id === fence.weatherScheduleId &&
    weather.agentId === agentId &&
    weather.cron === fence.weatherCron &&
    (fence.scheduleId === weather.id ||
      (defaultWeatherSchedule(weather) &&
        eveningScheduleIsCurrent(fence, agentId, timeZone, now, lookAhead)))
  );
}

export type EveningPublicationFence = EveningScheduleFence &
  (
    | { commitment: EveningCommitment; calendar?: never; delivery?: never; combined?: never }
    | { calendar: true; commitment?: never; delivery?: never; combined?: never }
    | { delivery: EveningDelivery; commitment?: never; calendar?: never; combined?: never }
    | {
        combined: true;
        commitment?: EveningCommitment;
        calendar?: true;
        delivery?: EveningDelivery;
      }
  );

export type EveningDelivery = BriefingDelivery & { previousDeliveryDate: string };

export const EVENING_DELIVERY_SCAN_LIMIT = 60;

export function eveningDelivery(
  delivery: BriefingDelivery,
  tomorrow: string,
): delivery is EveningDelivery {
  return !!delivery.previousDeliveryDate && delivery.deliveryDate === tomorrow;
}

export function eveningPublicationKey(agentId: string, fence: EveningPublicationFence): string {
  const lane = fence.combined
    ? 'combined:'
    : fence.calendar
      ? 'calendar:'
      : fence.delivery
        ? 'delivery:'
        : '';
  return `evening-look-ahead:${lane}${agentId}:${fence.tomorrow}`;
}

/** A queued occurrence can cross the deployment that replaces the separate saves. */
export function priorEveningPublicationKeys(agentId: string, fence: EveningPublicationFence) {
  if (!fence.combined) return {};
  const suffix = `${agentId}:${fence.tomorrow}`;
  return {
    commitment: fence.commitment ? `evening-look-ahead:${suffix}` : undefined,
    calendar: fence.calendar ? `evening-look-ahead:calendar:${suffix}` : undefined,
    delivery: fence.delivery ? `evening-look-ahead:delivery:${suffix}` : undefined,
  };
}

export function alreadyPublishedEveningFindings(
  keys: ReturnType<typeof priorEveningPublicationKeys>,
  published: ReadonlySet<string>,
  fence: EveningPublicationFence,
) {
  return {
    ...(keys.commitment && published.has(keys.commitment)
      ? { inactiveEveningCommitment: true as const }
      : {}),
    ...(keys.calendar && published.has(keys.calendar)
      ? { inactiveEveningCalendar: true as const }
      : {}),
    ...(keys.delivery && published.has(keys.delivery) && fence.delivery
      ? { inactiveDeliveryKeys: [fence.delivery.momentKey] }
      : {}),
  };
}

export function eveningScheduleIsCurrent(
  fence: EveningScheduleFence,
  agentId: string,
  timeZone: unknown,
  now: Date,
  schedule: Records['schedules'] | undefined,
): boolean {
  return (
    timeZone === fence.timeZone &&
    nextCivilDay(ownerLocalDay(timeZone, now)) === fence.tomorrow &&
    schedule?.enabled === true &&
    schedule.id === fence.scheduleId &&
    schedule.agentId === agentId &&
    (fence.cron === undefined || schedule.cron === fence.cron) &&
    isBuiltInTomorrowCheck(schedule.name, schedule.taskTemplate)
  );
}

/** Current source, privacy scope and schedule must all agree at the write boundary. */
export function eveningPublicationIsCurrent(input: {
  fence: EveningPublicationFence;
  agentId: string;
  timeZone: unknown;
  now: Date;
  schedule: Records['schedules'] | undefined;
  commitment: EveningCommitment | undefined;
  conversation: Records['conversations'] | undefined;
  messages: readonly Records['messages'][];
}): boolean {
  const { fence, agentId, timeZone, now, schedule, commitment, conversation, messages } = input;
  const expected = fence.commitment;
  if (
    !eveningScheduleIsCurrent(fence, agentId, timeZone, now, schedule) ||
    !expected ||
    !commitment ||
    commitment.id !== expected.id ||
    commitment.agentId !== agentId ||
    commitment.conversationId !== expected.conversationId ||
    commitment.sourceMessageId !== expected.sourceMessageId ||
    commitment.sourceOccurrenceKey !== expected.sourceOccurrenceKey ||
    !(commitment.dueAt instanceof Date) ||
    commitment.dueAt.getTime() !== expected.dueAt?.getTime() ||
    commitment.title !== expected.title ||
    commitment.nextAction !== expected.nextAction ||
    !eligibleEveningCommitment(commitment, now, fence.timeZone, fence.tomorrow) ||
    conversation?.id !== commitment.conversationId ||
    conversation.agentId !== agentId ||
    conversation.channel !== 'chat' ||
    conversation.trust !== 'owner' ||
    isOwnerContextFixtureConversationMetadata(conversation.metadata)
  )
    return false;
  return eveningSourceIds(commitment).every((id) =>
    messages.some(
      (message) =>
        message.id === id &&
        message.conversationId === conversation.id &&
        message.role === 'user' &&
        message.origin === 'owner' &&
        message.hiddenAt == null &&
        !isOwnerContextFixtureMessageSource(message.channelMessageId),
    ),
  );
}
