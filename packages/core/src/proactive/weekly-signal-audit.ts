import {
  calendarOccurrenceKey,
  type Records,
  recordWeeklyAuditMisses,
  WEEKLY_SIGNAL_AUDIT,
  type WeeklyAuditAuthority,
  type WeeklyAuditFact,
  type WeeklyAuditReceiptLink,
  type WeeklyAuditReport,
  type WeeklyAuditStage,
  type WeeklySignalAuditRepository,
  weeklyAuditDefinition,
  weeklyAuditHash,
  weeklyAuditScopeKey,
} from '@assistant/persistence';
import type { BriefingCalendarEvent } from '../workflow/briefing.js';
import { nextRun } from '../workflow/schedule-time.js';
import { isPhysicalLocation } from './calendar-salience.js';
import { isFlightLikeCalendarEvent } from './flight-calendar.js';
import { eventLeadMoments } from './pulse.js';
import { reduceOwnerSchoolWeek } from './weekly-owner-school-audit.js';
import { reduceRenewalWeek } from './weekly-renewal-audit.js';
import { reduceShipmentWeek } from './weekly-shipment-audit.js';
import {
  reduceCollectedWeeklySignals,
  type WeeklySignalRuntime,
  weeklyAuditLead,
} from './weekly-signal-collection.js';

const DAY = 86_400_000;
const LEAD = 45 * 60_000;
const MAX_OBSERVATIONS = 500;

export function weeklyAuditWindow(due: Date, timeZone: string) {
  const midnight = '0 0 * * 1';
  const end = nextRun(midnight, timeZone, new Date(due.getTime() - 2 * DAY));
  if (
    nextRun(WEEKLY_SIGNAL_AUDIT.cron, timeZone, new Date(end.getTime() - 1)).getTime() !==
    due.getTime()
  )
    return null;
  const start = nextRun(midnight, timeZone, new Date(end.getTime() - 8 * DAY));
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return { start, end, startDate: date.format(start), endDate: date.format(end), cutoff: due };
}

export type WeeklyAuditWindow = NonNullable<ReturnType<typeof weeklyAuditWindow>>;

type Tick = {
  at: Date;
  result: 'scheduling' | 'source-read' | 'selection' | 'delivery' | 'quiet' | 'unknown';
};
export interface WeeklyAuditObservation {
  event: BriefingCalendarEvent;
  observedAt: Date;
  /** Trace ticks must identify exact scheduled instants, including known scheduler outages. */
  trace?: { revision: string; complete: boolean; ticks: readonly Tick[] };
  notices?: readonly (WeeklyAuditReceiptLink & { revision: string })[];
}

/** Trusted installation-local evidence seam. No provider or data collection is enabled by default. */
export type WeeklyAuditEvidenceReader = (input: {
  agentId: string;
  authority: WeeklyAuditAuthority;
  window: WeeklyAuditWindow;
}) => Promise<{
  scopeKey: string;
  coverage: WeeklyAuditReport['coverage'];
  observations: readonly WeeklyAuditObservation[];
}>;

export function weeklyAuditEventRevision(event: BriefingCalendarEvent): string {
  return weeklyAuditHash(
    event.start,
    event.end,
    event.status ?? '',
    event.summary,
    event.location ?? '',
    event.ownerParticipation?.status ?? '',
    String(event.ownerParticipation?.identityVerified),
    event.ownerParticipation?.basis ?? '',
    String(event.allDay),
    String(isFlightLikeCalendarEvent(event)),
  );
}

function observationKey(event: BriefingCalendarEvent, authority: WeeklyAuditAuthority) {
  if (
    event.calendarId !== authority.grant.calendarId ||
    !event.eventId ||
    (event.recurringEventId &&
      !event.allDay &&
      !/(?:Z|[+-]\d{2}:\d{2})$/.test(event.originalStartTime ?? ''))
  )
    return null;
  const providerKey = calendarOccurrenceKey(event);
  return providerKey ? weeklyAuditHash(authority.grant.accountId, providerKey) : null;
}

function eligible(event: BriefingCalendarEvent, start: number, window: WeeklyAuditWindow) {
  const participation = event.ownerParticipation;
  return (
    start >= window.start.getTime() &&
    start < window.end.getTime() &&
    /(?:Z|[+-]\d{2}:\d{2})$/.test(event.start) &&
    event.status === 'confirmed' &&
    !event.allDay &&
    !isFlightLikeCalendarEvent(event) &&
    isPhysicalLocation(event.location ?? '') &&
    participation?.status === 'accepted' &&
    participation.identityVerified &&
    participation.basis === 'attendee-email'
  );
}

function leadKeys(event: BriefingCalendarEvent, startsAt: number): Set<string> {
  const salient = [{ event, score: 0, reasons: ['it is at a physical venue'] }];
  const tick = new Date(startsAt - LEAD);
  return new Set(
    [false, true].flatMap((mode) =>
      eventLeadMoments(salient, tick, mode).map((moment) => moment.key),
    ),
  );
}

function verdictForTrace(
  trace: WeeklyAuditObservation['trace'],
  revision: string,
  leadOpens: number,
  deadline: number,
  timeZone: string,
  cadence: WeeklyAuditAuthority['grant']['pulseCadence'],
): WeeklyAuditStage | 'quiet' | 'unresolved' {
  if (!trace?.complete || trace.revision !== revision || (cadence !== 10 && cadence !== 20))
    return 'unresolved';

  // Use the cadence bound to the grant. The reader's completeness flag
  // cannot establish that all scheduled slots were actually observed.
  const ticks = new Set(trace.ticks.map(({ at }) => at.getTime()));
  if (!ticks.size || ticks.size !== trace.ticks.length) return 'unresolved';
  const cron = `*/${cadence} * * * *`;
  let slot = nextRun(cron, timeZone, new Date(leadOpens - 1));
  while (slot.getTime() < deadline) {
    if (!ticks.delete(slot.getTime())) return 'unresolved';
    slot = nextRun(cron, timeZone, slot);
  }
  if (ticks.size) return 'unresolved';
  const result = trace.ticks[0]?.result;
  // Mixed evidence does not establish a single failure that blocked the entire window.
  return result && result !== 'unknown' && trace.ticks.every((tick) => tick.result === result)
    ? result
    : 'unresolved';
}

export async function runWeeklySignalAudit(
  store: WeeklySignalAuditRepository,
  task: Pick<
    Records['tasks'],
    'id' | 'agentId' | 'type' | 'trust' | 'trigger' | 'externalEventId' | 'leaseToken'
  >,
  readEvidence?: WeeklyAuditEvidenceReader,
  runtime?: WeeklySignalRuntime,
): Promise<boolean> {
  const trigger = task.trigger as {
    source?: string;
    payload?: {
      scheduleId?: unknown;
      schedule?: unknown;
      occurrenceId?: unknown;
      weeklyAuditGrantRevision?: unknown;
    };
  } | null;
  const payload = trigger?.payload;
  if (
    trigger?.source !== 'schedule' ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    typeof payload?.scheduleId !== 'string' ||
    !/^[a-f0-9-]{36}$/i.test(payload.scheduleId) ||
    payload.schedule !== weeklyAuditDefinition(runtime?.family).name ||
    !task.leaseToken
  )
    return false;
  const prefix = `schedule:${payload.scheduleId}:`;
  const occurrence = payload.occurrenceId;
  if (
    typeof occurrence !== 'string' ||
    occurrence !== task.externalEventId ||
    !occurrence.startsWith(prefix)
  )
    return false;
  const due = new Date(occurrence.slice(prefix.length));
  const now = runtime?.now() ?? new Date();
  if (!Number.isFinite(due.getTime()) || due > now) return false;

  const authority = await store.authority(task.agentId, payload.scheduleId);
  if (
    !authority ||
    authority.grant.family !== runtime?.family ||
    (authority.grant.pulseScheduleId && !runtime)
  )
    return false;
  const window = weeklyAuditWindow(due, authority.grant.timeZone);
  const lead = weeklyAuditLead(authority.grant.family);
  if (!window || Date.parse(authority.grant.enrolledAt) > window.start.getTime() - lead)
    return false;
  const scopeKey = weeklyAuditScopeKey(task.agentId, authority);
  const input = await (runtime?.family ? undefined : readEvidence)?.({
    agentId: task.agentId,
    authority,
    window,
  }).catch(() => {
    throw new Error('Weekly audit evidence could not be read');
  });
  const validInput =
    input?.scopeKey === scopeKey && input.observations.length <= MAX_OBSERVATIONS
      ? input
      : undefined;
  const sourceIsAvailable = validInput && validInput.coverage !== 'unavailable';
  const observations = sourceIsAvailable ? validInput.observations : [];
  const report: WeeklyAuditReport = {
    ...(authority.grant.family ? { family: authority.grant.family } : {}),
    scheduleId: authority.scheduleId,
    grantRevision: authority.grant.revision,
    scopeKey,
    startDate: window.startDate,
    endDate: window.endDate,
    timeZone: authority.grant.timeZone,
    coverage: validInput?.coverage ?? 'unavailable',
    eligible: 0,
    delivered: 0,
    quiet: 0,
    misses: 0,
    unresolved: 0,
    top: [],
  };
  if (runtime) {
    if (
      authority.grant.accountId !== runtime.accountKey ||
      (!authority.grant.pulseCadence &&
        runtime.family !== 'shipment' &&
        runtime.family !== 'school' &&
        runtime.family !== 'renewal') ||
      payload.weeklyAuditGrantRevision !== authority.grant.revision
    )
      return false;
    const evidence = await runtime.collection.read(
      task.agentId,
      authority,
      new Date(
        window.start.getTime() - (runtime.family ? lead + 2 * 60 * 60_000 : 3 * 60 * 60_000),
      ),
      window.cutoff,
      now,
    );
    if (runtime.family === 'shipment')
      await reduceShipmentWeek(store, task.agentId, report, window, evidence);
    else if (runtime.family === 'renewal') reduceRenewalWeek(report, window, evidence);
    else if (runtime.family === 'school') reduceOwnerSchoolWeek(report, window, evidence);
    else
      await reduceCollectedWeeklySignals(
        store,
        task.agentId,
        window,
        report,
        evidence,
        authority.grant.pulseCadence ?? 20,
      );
    return store.file(
      { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
      authority,
      report,
    );
  }
  const latest = new Map<string, WeeklyAuditObservation>();
  const ambiguous = new Set<string>();
  for (const observation of observations) {
    const key = observationKey(observation.event, authority);
    const time = observation.observedAt.getTime();
    if (!key || !Number.isFinite(time) || time > window.cutoff.getTime()) {
      report.coverage = 'partial';
      continue;
    }
    const previous = latest.get(key);
    if (!previous || time > previous.observedAt.getTime()) {
      latest.set(key, observation);
      ambiguous.delete(key);
    } else if (time === previous.observedAt.getTime()) {
      // The reader must provide one reconciled record per occurrence and observation time.
      ambiguous.add(key);
    }
  }

  const ranked: WeeklyAuditReport['top'] = [];
  for (const [key, observation] of latest) {
    const { event, observedAt } = observation;
    if (ambiguous.has(key)) {
      report.coverage = 'partial';
      continue;
    }
    const start = Date.parse(event.start);
    if (!event.allDay && (!Number.isFinite(start) || !Number.isFinite(Date.parse(event.end)))) {
      report.coverage = 'partial';
      continue;
    }
    if (!eligible(event, start, window)) continue;
    const opens = start - LEAD;
    if (observedAt.getTime() > opens) {
      report.coverage = 'partial';
      continue;
    }
    report.eligible += 1;
    const revision = weeklyAuditEventRevision(event);
    const keys = leadKeys(event, start);
    const links = (observation.notices ?? []).filter(
      (link) =>
        link.revision === revision &&
        /^[a-zA-Z0-9:-]{1,100}$/.test(link.momentId) &&
        /^[a-f0-9-]{36}$/i.test(link.messageId),
    );
    const receipts = (await store.receipts(task.agentId, links.slice(0, 16))).filter(
      (receipt) =>
        keys.has(receipt.key) &&
        receipt.deliveredAt.getTime() >= opens &&
        receipt.deliveredAt <= window.cutoff,
    );
    if (receipts.some((receipt) => receipt.deliveredAt.getTime() < start)) {
      report.delivered += 1;
      continue;
    }
    const verdict = receipts.length
      ? 'timing'
      : links.length
        ? 'unresolved'
        : verdictForTrace(
            observation.trace,
            revision,
            opens,
            start,
            authority.grant.timeZone,
            authority.grant.pulseCadence,
          );
    if (verdict === 'quiet') report.quiet += 1;
    else if (verdict === 'unresolved') report.unresolved += 1;
    else {
      ranked.push({
        key,
        sourceRef: weeklyAuditHash(scopeKey, key, revision),
        deadline: new Date(start).toISOString(),
        stage: verdict,
      });
    }
  }
  recordWeeklyAuditMisses(report, ranked);
  return store.file(
    { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
    authority,
    report,
  );
}

export function weeklyAuditFacts(
  event: BriefingCalendarEvent,
  authority: WeeklyAuditAuthority,
): WeeklyAuditFact | null {
  const key = observationKey(event, authority);
  if (!key || event.visibility === 'private' || event.visibility === 'confidential') return null;
  const startsAt = Date.parse(event.start);
  // Explicit cancellation tombstones may lack start/end.
  if (!Number.isFinite(startsAt) && event.status !== 'cancelled') return null;
  const time = Number.isFinite(startsAt) ? startsAt : 0;
  const participation = event.ownerParticipation;
  const eligible =
    time > 0 &&
    Number.isFinite(Date.parse(event.end)) &&
    /(?:Z|[+-]\d{2}:\d{2})$/.test(event.start) &&
    event.status === 'confirmed' &&
    !event.allDay &&
    !isFlightLikeCalendarEvent(event) &&
    isPhysicalLocation(event.location ?? '') &&
    participation?.identityVerified === true &&
    participation.basis === 'attendee-email' &&
    participation.status === 'accepted';
  return {
    key,
    revision: weeklyAuditEventRevision(event),
    startsAt: time,
    eligible,
    momentDigests: eligible ? [...leadKeys(event, time)].map((key) => weeklyAuditHash(key)) : [],
  };
}
