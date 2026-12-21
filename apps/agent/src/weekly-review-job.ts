import { createHash, randomUUID } from 'node:crypto';
import {
  type GoogleOnCallReader,
  onCallBindingCurrent,
} from '@assistant/application/google-household-calendar';
import { vehicleServicePreviewEnabled } from '@assistant/config';
import {
  type BriefingCalendarReader,
  careLeadWindow,
  findConflicts,
  ownerNoticeObservationFence,
  weeklyRenewalLeadWindow,
  weeklyReviewWindow,
} from '@assistant/core';
import {
  assessScheduledCareWithDuty,
  type CareCoverageDay,
  type CareCoverageWitness,
  type CareWeekRequest,
  extendedCareFinding,
} from '@assistant/core/proactive/care-coverage';
import {
  agents,
  conversations,
  type Db,
  lockPostgresPrivacyObservationFence,
  maintenanceCursors,
  messages,
  postgresCaregiverCoverageCurrent,
  postgresSchoolCareCurrent,
  postgresSchoolPickupCurrent,
  postgresWeeklyCareCurrent,
  proactiveMoments,
  readLockedPostgresHouseholdCalendar,
  schedules,
  type TaskRow,
} from '@assistant/db';
import {
  decodeRecord,
  FirestoreOwnerNoticeRepository,
  firestoreCaregiverCoverageCurrent,
  firestoreSchoolCareCurrent,
  firestoreSchoolPickupCurrent,
  firestoreWeeklyCareCurrent,
  type InstallationStore,
  proactiveMomentDocumentId,
  readFirestoreHouseholdCalendarInTransaction,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  CARE_LEAD_SCHEDULE,
  type GoogleCalendarConnectionState,
  horizonUrgency,
  isCareLeadSchedule,
  isWeeklyRenewalLeadSchedule,
  isWeeklyReviewSchedule,
  ownerLocalDay,
  type Records,
  schoolBreakCoverageKind,
  schoolCareDeliveryReceiptName,
  schoolCareRatingKind,
  scoreEligibleMoment,
  shippingLeadRevision,
  WEEKLY_RENEWAL_LEAD_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyBirthdayShippingReceipt,
  weeklyBirthdayShippingSectionLimit,
  weeklyConflictReceipt,
  weeklyLogisticsRows,
  weeklyRenewalGrantKey,
  weeklyRenewalReceiptName,
  weeklyRenewalSectionLimit,
  weeklyRenewalSectionTitle,
  weeklyReviewItemLimit,
  weeklyReviewPublicationWitness,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentDeps } from './deps.js';
import type { WeeklySchoolReader } from './school-dismissal.js';
import {
  firestoreWeeklyBirthdays,
  postgresWeeklyBirthdays,
  type WeeklyBirthdayShippingFinding,
  weeklyBirthdayShippingFindings,
} from './weekly-birthday-shipping.js';
import { holidayShippingAuthority, readHolidayShipping } from './weekly-holiday-shipping.js';
import { weeklyOnCallFindings } from './weekly-on-call.js';
import {
  appendRenewalAudit,
  appendRenewalAuditRollback,
  renewalAuditContext,
  renewalAuditResult,
  renewalPublicationContext,
  startRenewalAudit,
} from './weekly-renewal-audit.js';
import {
  firestoreWeeklyRenewals,
  postgresWeeklyRenewals,
  retainWeeklyRenewals,
  type WeeklyRenewal,
} from './weekly-renewal-reminders.js';
import {
  firestoreVehicleCards,
  serviceCard,
  sqlVehicleCards,
  VehicleActivityReadFailed,
  vehicleMoment,
  vehicleMomentId,
} from './weekly-vehicle-service.js';

/** C7 supplies assessed intervals and a current, owner-scoped evidence witness. */
export interface WeeklyCareCoverage extends CareCoverageWitness {
  days: readonly CareCoverageDay[];
}

type ReadCare = (request: CareWeekRequest) => Promise<WeeklyCareCoverage | null>;
type ReviewScheduleTrigger = {
  source?: string;
  payload?: { schedule?: string; scheduleId?: string; occurrenceId?: string };
};
const savedReviewSummary = 'Weekly review saved';
type CalendarSelection = { connectionId: string | null; revision: string | null };
export type WeeklyCalendarReader = (
  window: Parameters<BriefingCalendarReader>[0],
) => Promise<Awaited<ReturnType<BriefingCalendarReader>> & { selection?: CalendarSelection }>;

export function weeklyCalendarSelection(
  state: GoogleCalendarConnectionState | null,
): CalendarSelection {
  return {
    connectionId: state?.connection?.id ?? null,
    revision: state?.household?.revision ?? null,
  };
}

class WeeklyReviewEvidenceExpired extends Error {}

type Finding = {
  key: string;
  title: string;
  detail: string;
  childId?: string;
  careGap?: true;
  closure?: true;
  coveredClosure?: true;
  rotaBound?: true;
  onCall?: true;
  calendarConflict?: true;
  timeSensitiveCare?: true;
  careDeadline?: { kind: 'break-coverage' | 'school-day-change'; at: string };
};
type Decision = { week: string; messageId: string | null; delivered: string[] };

// Rank only current, authorized and previously unseen logistics under contention.
// An uncovered interval already in progress needs attention immediately.
function weeklyCarePriority(finding: Finding, at: Date) {
  if (!finding.timeSensitiveCare) return 0;
  const deadline = finding.careDeadline;
  if (!deadline) return 1;
  return scoreEligibleMoment(deadline.kind, {
    urgency: horizonUrgency(new Date(Math.max(+at, Date.parse(deadline.at))), at, 'digest'),
    confidence: 1,
    novelty: 1,
    preference: 1,
  });
}

function findingKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function readDecision(value: unknown): Decision | null {
  return typeof value === 'string' ? (JSON.parse(value) as Decision) : null;
}

async function staleChildren<T extends { childId: string }>(
  bindings: T[] | undefined,
  current: (binding: T) => Promise<boolean>,
) {
  const stale = new Set<string>();
  for (const binding of bindings ?? []) {
    if (!(await current(binding))) stale.add(binding.childId);
  }
  return stale;
}

export async function weeklyReviewJob(
  deps: Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>,
  task: TaskRow,
  clock: () => Date,
  calendarReader: WeeklyCalendarReader | undefined,
  readCare?: ReadCare,
  readSchool?: WeeklySchoolReader,
  readOnCall?: GoogleOnCallReader,
  mayReadRenewalMail?: () => boolean,
) {
  const input = [
    deps,
    task,
    clock,
    calendarReader,
    readCare,
    readSchool,
    readOnCall,
    mayReadRenewalMail,
  ] as const;
  const review = await runWeeklyReview(...input);
  if ((task.trigger as ReviewScheduleTrigger).payload?.schedule !== CARE_LEAD_SCHEDULE.name)
    return review;
  const reminder = await runWeeklyReview(...input, 3);
  if (!review.done) return review;
  return !reminder.done || reminder.summary === savedReviewSummary ? reminder : review;
}

async function runWeeklyReview(
  deps: Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>,
  task: TaskRow,
  clock: () => Date,
  calendarReader: WeeklyCalendarReader | undefined,
  readCare?: ReadCare,
  readSchool?: WeeklySchoolReader,
  readOnCall?: GoogleOnCallReader,
  mayReadRenewalMail?: () => boolean,
  leadDays: 14 | 3 = 14,
) {
  const trigger = task.trigger as ReviewScheduleTrigger;
  const { schedule: scheduleName, scheduleId, occurrenceId } = trigger.payload ?? {};
  const lead = scheduleName === CARE_LEAD_SCHEDULE.name;
  const reminder = lead && leadDays === 3;
  const renewalOnly = scheduleName === WEEKLY_RENEWAL_LEAD_SCHEDULE.name;
  const fullReview = !lead && !renewalOnly;
  const checkVehicle = fullReview && vehicleServicePreviewEnabled(deps.config);
  const windowFor = lead
    ? (zone: string, at: Date) => {
        const leadWindow = careLeadWindow(zone, at, leadDays);
        return (
          leadWindow && {
            ...leadWindow,
            scope: leadWindow.dueAt.toISOString(),
            start: at,
            end: at,
          }
        );
      }
    : (zone: string, at: Date) => {
        const weekly = renewalOnly
          ? weeklyRenewalLeadWindow(zone, at)
          : weeklyReviewWindow(zone, at);
        return (
          weekly && {
            ...weekly,
            scope: renewalOnly ? ownerLocalDay(zone, at) : weekly.monday,
            breakStart: null,
          }
        );
      };
  const inactive = { done: true, summary: 'Weekly review skipped (stale or disabled occurrence)' };
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.conversationId ||
    trigger.source !== 'schedule' ||
    (fullReview && scheduleName !== WEEKLY_REVIEW_SCHEDULE.name) ||
    !scheduleId ||
    occurrenceId !== task.externalEventId ||
    !occurrenceId?.startsWith(`schedule:${scheduleId}:`)
  )
    return inactive;

  const { agentId } = task;
  const store = deps.config.PERSISTENCE_DRIVER === 'firestore' ? deps.firestoreStore : undefined;
  if (
    deps.config.PERSISTENCE_DRIVER === 'firestore' &&
    (!store || agentId !== deps.config.FIRESTORE_AGENT_ID)
  )
    return inactive;
  const owner = store
    ? (await store.doc('agents', agentId).get()).data()
    : (await deps.db.select().from(agents).where(eq(agents.id, agentId)))[0];
  if (owner?.id !== agentId || typeof owner.timezone !== 'string') return inactive;
  const timeZone = owner.timezone;
  const now = clock();
  if (lead && !readCare) return inactive;
  const window = windowFor(timeZone, now);
  if (!window || occurrenceId !== `schedule:${scheduleId}:${window.dueAt.toISOString()}`)
    return inactive;
  const current = (schedule: Records['schedules'] | undefined, zone: unknown, at: Date) =>
    schedule?.id === scheduleId &&
    schedule.agentId === agentId &&
    schedule.enabled &&
    (lead
      ? isCareLeadSchedule(schedule)
      : renewalOnly
        ? isWeeklyRenewalLeadSchedule(schedule)
        : isWeeklyReviewSchedule(schedule)) &&
    schedule.lastRunAt !== null &&
    schedule.lastRunAt >= window.dueAt &&
    schedule.nextRunAt !== null &&
    schedule.nextRunAt > window.dueAt &&
    zone === timeZone &&
    windowFor(timeZone, at)?.scope === window.scope;

  const cursor = `${reminder ? 'school-care-reminder-v1' : lead ? 'school-care-lead-v1' : 'weekly-review-v1'}:${agentId}`;
  const schedule = store
    ? decodeRecord<Records['schedules'] | undefined>(
        (await store.doc('schedules', scheduleId).get()).data(),
      )
    : (await deps.db.select().from(schedules).where(eq(schedules.id, scheduleId)))[0];
  if (!current(schedule, timeZone, now)) return inactive;
  const old = readDecision(
    renewalOnly
      ? null
      : store
        ? (await store.doc('maintenanceCursors', cursor).get()).get('cursor')
        : (
            await deps.db
              .select()
              .from(maintenanceCursors)
              .where(eq(maintenanceCursors.name, cursor))
          )[0]?.cursor,
  );
  const result = (decision: Decision) => ({
    done: true,
    summary: decision.messageId ? savedReviewSummary : 'Weekly review quiet',
  });
  if (old?.week === window.scope) return result(old);

  const quietRenewal = { done: true, summary: 'Weekly renewal reminder quiet' };
  const weeklyAuthority = (row: Records['schedules'] | undefined) =>
    row?.agentId === agentId && row.enabled && isWeeklyReviewSchedule(row);
  const weeklySchedule = !renewalOnly
    ? schedule
    : store
      ? decodeRecord<Records['schedules'] | undefined>(
          (
            await store
              .collection('schedules')
              .where('agentId', '==', agentId)
              .where('name', '==', WEEKLY_REVIEW_SCHEDULE.name)
              .limit(1)
              .get()
          ).docs[0]?.data(),
        )
      : (
          await deps.db
            .select()
            .from(schedules)
            .where(
              and(eq(schedules.agentId, agentId), eq(schedules.name, WEEKLY_REVIEW_SCHEDULE.name)),
            )
        )[0];
  if (renewalOnly && (!weeklyAuthority(weeklySchedule) || !mayReadRenewalMail?.()))
    return quietRenewal;
  const renewalScheduleId = renewalOnly ? weeklySchedule?.id : undefined;
  const fence = store
    ? await readPrivacyErasureFence(store, agentId)
    : await ownerNoticeObservationFence(deps.db, agentId);
  const renewalOwner = { agentId, timeZone };
  const grantKey = weeklyRenewalGrantKey(agentId, weeklySchedule?.id ?? scheduleId);
  const renewalReads = !lead && mayReadRenewalMail?.();
  const publicationDay = ownerLocalDay(timeZone, now);
  const auditAttempt =
    store &&
    renewalOnly &&
    renewalReads &&
    !deps.config.RESTORE_REHEARSAL &&
    !deps.config.ASSISTANT_RELEASE_WRITES_PAUSED
      ? await startRenewalAudit(store, task, scheduleId, grantKey, publicationDay).catch(() => null)
      : null;
  let rejectedRenewals: readonly WeeklyRenewal[] = [];
  const observedRenewals = renewalReads
    ? await (store
        ? firestoreWeeklyRenewals(store, renewalOwner, grantKey, now)
        : postgresWeeklyRenewals(deps.db, renewalOwner, grantKey, now)
      ).catch(() => null)
    : null;
  if (renewalOnly && !observedRenewals?.items.length) return quietRenewal;
  const renewalReceipt = (key: string) => weeklyRenewalReceiptName(agentId, key);
  const renewalDayChanged = (at: Date) =>
    observedRenewals?.grant && ownerLocalDay(timeZone, now) !== ownerLocalDay(timeZone, at);
  const rotaWindow = { timeMin: window.start.toISOString(), timeMax: window.end.toISOString() };
  const [calendar, care, rota] = await Promise.all([
    (fullReview ? calendarReader : undefined)?.({
      agentId,
      timeMin: new Date(Math.max(+window.start, +now)),
      timeMax: window.end,
    }).catch(() => null),
    (renewalOnly ? undefined : readCare)?.({
      ownerId: agentId,
      weekStart: window.monday,
      timeZone,
      now,
    }).catch(() => null),
    (fullReview ? readOnCall : undefined)?.(agentId, rotaWindow, now).catch(() => ({
      state: 'unknown' as const,
    })),
  ]);
  const dateTime = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const stamp = (instant: string) => dateTime.format(new Date(instant));
  const calendarFindings: Finding[] = [];
  for (const conflict of findConflicts(calendar?.events ?? [], timeZone)) {
    if (
      conflict.classification !== 'personal_commitment_conflict' &&
      conflict.classification !== 'commitments_policy_overlap'
    )
      continue;
    if (
      Date.parse(conflict.overlapEnd) <= Math.max(+now, +window.start) ||
      Date.parse(conflict.overlapStart) >= +window.end
    )
      continue;
    const events = [conflict.a, conflict.b].map((group) => group[0]);
    const identities = events.map(
      (event) =>
        event?.iCalUID ??
        (event?.calendarId && event.eventId ? `${event.calendarId}:${event.eventId}` : null),
    );
    if (identities.some((identity) => !identity)) continue;
    const titles = events.map(
      (event) => event?.summary?.replace(/\s+/g, ' ').trim().slice(0, 100) || 'Untitled event',
    );
    calendarFindings.push({
      calendarConflict: true,
      key: findingKey(['overlap', identities.sort(), conflict.overlapStart, conflict.overlapEnd]),
      title: titles.join(' overlaps '),
      detail: `${stamp(conflict.overlapStart)} – ${stamp(conflict.overlapEnd)}. Review both commitments.`,
    });
  }

  const careCurrent = Boolean(
    care?.revision &&
      care.expiresAt > clock() &&
      (await care.isCurrent(clock()).catch(() => false)),
  );
  // The follow-up is useful only with a current, explicitly assessed care plan.
  if (reminder && !careCurrent) return { done: true, summary: 'Weekly review quiet' };
  const leadDates = new Map<string, Set<string>>();
  if (lead && careCurrent && care && window.breakStart) {
    // Use the confirmed closure run in this saved plan's week. A later day of
    // the same closure must not generate a new two-week notice for its gaps.
    const bindings = reminder
      ? (care.carePlanFences ?? [])
      : [...(care.carePlanFences ?? []), ...(care.schoolAuthorities ?? [])];
    const children = new Set(bindings.map(({ childId }) => childId));
    for (const childId of children) {
      const dates = care.days
        .filter((day) => day.childId === childId && day.school === 'closed')
        .map(({ date }) => date)
        .sort();
      const start = dates.indexOf(window.breakStart);
      if (start === -1) continue;
      const dayMs = 86_400_000;
      const first = Date.parse(window.breakStart);
      const previous = dates[start - 1];
      if (previous && first - Date.parse(previous) === dayMs) continue;
      const run = new Set<string>();
      for (const [index, date] of dates.slice(start).entries()) {
        if (Date.parse(date) !== first + index * dayMs) break;
        run.add(date);
      }
      leadDates.set(childId, run);
    }
  }
  const closureDates = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const schoolChildren = new Set(care?.schoolAuthorities?.map(({ childId }) => childId));
  const unknownCoverage = ' Care coverage is unverified.';
  const { monday, lastDay, scope } = window;
  const scheduledReviewDay = fullReview ? ownerLocalDay(timeZone, window.dueAt) : null;

  // The final provider read precedes the transaction, which fences local authority and evidence age.
  const school = !fullReview
    ? []
    : ((await readSchool?.({ ownerId: agentId, weekStart: monday, timeZone, now: clock() }).catch(
        () => [],
      )) ?? []);
  const schoolEvidence = school.filter(
    (item) => item.ownerId === agentId && item.weekStart === monday,
  );

  const initialHolidayAuthority =
    fullReview && calendarReader
      ? holidayShippingAuthority(
          (store
            ? await store.db.runTransaction((tx) =>
                readFirestoreHouseholdCalendarInTransaction(tx, store, agentId),
              )
            : await deps.db.transaction((tx) =>
                readLockedPostgresHouseholdCalendar(tx as unknown as Db, agentId),
              )
          ).base,
        )
      : null;
  const holiday =
    initialHolidayAuthority && calendarReader
      ? await readHolidayShipping(
          calendarReader,
          initialHolidayAuthority,
          agentId,
          timeZone,
          clock(),
        )
      : null;
  const holidayCurrent = (state: Parameters<typeof holidayShippingAuthority>[0]) => {
    const fresh = holidayShippingAuthority(state);
    return Boolean(
      fresh &&
        fresh.connection === initialHolidayAuthority?.connection &&
        fresh.revision === initialHolidayAuthority.revision &&
        holiday &&
        fresh.holidays.includes(holiday.source.holiday.calendarId) &&
        fresh.carriers.includes(holiday.source.cutoff.calendarId),
    );
  };
  const shippingReceipt = (key: string) => weeklyBirthdayShippingReceipt(agentId, key);
  const shippingFindings = (
    rows: Parameters<typeof weeklyBirthdayShippingFindings>[0],
    at: Date,
  ) => {
    const today = ownerLocalDay(timeZone, at);
    return weeklyBirthdayShippingFindings(rows, today > monday ? today : monday, lastDay);
  };

  // The final remote read detects provider cancellations and corrections.
  // The store can fence local consent and expiry, but cannot lock Google.
  const rotaReceipt =
    rota?.state === 'ready' &&
    rota.binding.ownerId === agentId &&
    rota.window.timeMin === rotaWindow.timeMin &&
    rota.window.timeMax === rotaWindow.timeMax &&
    (await rota.stillCurrent(clock()).catch(() => false))
      ? rota
      : null;
  const assessedDays = (care?.days ?? []).map((day) =>
    lead ? day : assessScheduledCareWithDuty(day, now, rotaReceipt),
  );
  const careFindings =
    careCurrent && care
      ? assessedDays.flatMap((day): Finding[] => {
          if (lead && !leadDates.get(day.childId)?.has(day.date)) return [];
          const label = day.childLabel?.replace(/\s+/g, ' ').trim().slice(0, 80);
          const identify = (title: string) => (label ? `${label} · ${title}` : title);
          const gaps: Finding[] =
            day.coverage === 'uncovered'
              ? day.gaps
                  .filter((gap) => Date.parse(gap.end) > +now)
                  .map((gap) => ({
                    key: findingKey([
                      reminder ? 'school-care-reminder' : 'care',
                      day.childId,
                      gap.start,
                      gap.end,
                    ]),
                    childId: day.childId,
                    title: identify('Care coverage needed'),
                    careDeadline: { kind: 'break-coverage' as const, at: gap.start },
                    timeSensitiveCare: true as const,
                    ...(day.school === 'closed' ? { careGap: true as const } : {}),
                    detail: `${stamp(gap.start)} – ${stamp(gap.end)}. Confirm who can cover this time.`,
                  }))
              : [];
          const covered =
            !lead &&
            (day.coverage === 'covered' || day.extendedCare?.primaryDutyNeedsConfirmation) &&
            extendedCareFinding(day, now);
          if (covered) {
            gaps.push({
              key: findingKey([
                day.coverage === 'covered' ? 'confirmed-care' : 'care-needs-confirmation',
                day.childId,
                day.date,
              ]),
              childId: day.childId,
              title: covered.title,
              detail: covered.detail,
              ...(day.extendedCare?.primaryDutyNeedsConfirmation && {
                timeSensitiveCare: true as const,
              }),
            });
          }
          if (day.extendedCare?.onCallUsed) for (const finding of gaps) finding.rotaBound = true;
          if (
            !lead &&
            day.school === 'early-dismissal' &&
            day.pickupAt &&
            Date.parse(day.pickupAt) > +now
          ) {
            const detail = day.coverage === 'unverified' ? ' Care after pickup is unverified.' : '';
            gaps.unshift({
              key: findingKey(['early-pickup', day.childId, day.date, day.pickupAt]),
              childId: day.childId,
              title: identify('Early pickup'),
              careDeadline: { kind: 'school-day-change', at: day.pickupAt },
              detail: `${stamp(day.pickupAt)}.${detail}`,
              timeSensitiveCare: true,
            });
          }
          if (
            !reminder &&
            day.school === 'closed' &&
            schoolChildren.has(day.childId) &&
            day.date >= ownerLocalDay(day.timeZone, now)
          ) {
            const date = closureDates.format(new Date(`${day.date}T12:00:00Z`));
            const coverage = day.coverage === 'unverified' ? unknownCoverage : '';
            gaps.push({
              key: findingKey(['school-closure', day.childId, day.date]),
              childId: day.childId,
              title: identify('School closed'),
              detail: `${date}.${coverage}`,
              closure: true,
              ...(day.coverage !== 'covered' && { timeSensitiveCare: true as const }),
              ...(day.extendedCare?.onCallUsed && { rotaBound: true as const }),
              ...(day.coverage === 'covered' ? { coveredClosure: true as const } : {}),
            });
          }
          return gaps;
        })
      : [];
  const partialCalendar = Boolean(fullReview && calendarReader && calendar?.complete !== true);
  const partialCare = Boolean(
    !renewalOnly &&
      readCare &&
      (!careCurrent ||
        assessedDays.some(
          (day) =>
            day.coverage === 'unverified' &&
            (!reminder || leadDates.get(day.childId)?.has(day.date)),
        )),
  );
  const complete = !partialCalendar && !partialCare;
  const receiptKeys = [
    ...new Set(
      careFindings.filter(({ careGap, closure }) => careGap || closure).map(({ key }) => key),
    ),
  ];

  const rotaExpected = Boolean(rota && rota.state !== 'off');
  let rejectedWrite = false;

  function currentBindings(
    state: {
      base: GoogleCalendarConnectionState | null;
      household: GoogleCalendarConnectionState | null;
    } | null,
  ) {
    const selection = weeklyCalendarSelection(state?.base ?? null);
    return {
      rota: Boolean(
        rotaReceipt && onCallBindingCurrent(state?.household ?? null, rotaReceipt.binding),
      ),
      holiday: Boolean(holiday && holidayCurrent(state?.base ?? null)),
      calendar:
        !calendar?.selection ||
        (calendar.selection.connectionId === selection.connectionId &&
          calendar.selection.revision === selection.revision),
    };
  }
  function prepare(
    previous: Decision | null,
    at: Date,
    staleCare: Set<string>,
    staleSchools: Set<string>,
    received: Set<string>,
    bindings: ReturnType<typeof currentBindings>,
    boundSchool: Awaited<ReturnType<WeeklySchoolReader>>,
    shipping: readonly WeeklyBirthdayShippingFinding[],
    renewals: readonly WeeklyRenewal[],
  ) {
    const seen = new Set(previous?.delivered ?? []);
    const expiredCare = Boolean(care && care.expiresAt <= at);
    const expiredSources = expiredCare || staleCare.size > 0 || staleSchools.size > 0;
    const verifiedRota = rotaReceipt && bindings.rota && +at < Date.parse(rotaReceipt.expiresAt);
    const partialRota = rotaExpected && !verifiedRota;
    rejectedWrite ||= expiredSources || partialRota || !bindings.calendar;
    const currentCare = expiredCare
      ? []
      : careFindings.flatMap((finding) => {
          const child = finding.childId;
          if (!child || staleSchools.has(child)) return [];
          if (!staleCare.has(child) && (!finding.rotaBound || verifiedRota))
            return finding.coveredClosure && !lead ? [] : [finding];
          return finding.closure
            ? [
                {
                  ...finding,
                  detail: finding.detail.endsWith(unknownCoverage)
                    ? finding.detail
                    : finding.detail + unknownCoverage,
                },
              ]
            : [];
        });
    const rotaFindings: Finding[] = verifiedRota
      ? weeklyOnCallFindings(
          rotaReceipt,
          careCurrent && !expiredCare
            ? (care?.days ?? []).filter(
                ({ childId }) => !staleCare.has(childId) && !staleSchools.has(childId),
              )
            : [],
          at,
        ).map(({ identity, hasCareImpact, ...finding }) => ({
          ...finding,
          key: findingKey(identity),
          onCall: true,
          ...(hasCareImpact && { timeSensitiveCare: true as const }),
        }))
      : [];
    const currentSchool = boundSchool.filter(
      ({ expiresAt, occurrences }) =>
        expiresAt > at && occurrences.every(({ pickupAt }) => Date.parse(pickupAt) > +at),
    );
    const stalePickup = schoolEvidence.length !== currentSchool.length;
    rejectedWrite ||= stalePickup;
    const schoolFindings = currentSchool.flatMap((item): Finding[] => {
      const first = item.occurrences[0];
      if (!first) return [];
      const localTime = new Intl.DateTimeFormat('en-US', {
        timeZone: item.timeZone,
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(new Date(first.pickupAt));
      return [
        {
          key: findingKey([
            'school-dismissal',
            item.childId,
            item.schoolId,
            item.schoolRevision,
            item.calendarId,
            monday,
            item.timeZone,
            item.occurrences,
          ]),
          title: `Early dismissal all week, pickups at ${localTime}`,
          careDeadline: { kind: 'school-day-change', at: first.pickupAt },
          detail: item.childLabel.replace(/\s+/g, ' ').trim().slice(0, 80),
          timeSensitiveCare: true,
        },
      ];
    });
    const fresh = [
      ...schoolFindings,
      ...(bindings.calendar ? calendarFindings : []),
      ...currentCare,
      ...rotaFindings,
    ];
    const items = [...new Map(fresh.map((finding) => [finding.key, finding])).values()].filter(
      ({ key }) => !seen.has(key) && !received.has(key),
    );
    const schoolCandidatesFor = (findings: readonly Finding[]) =>
      !renewalOnly && care
        ? findings.flatMap(({ key, childId, closure, careGap, rotaBound }, index) => {
            if ((!closure && !careGap) || !childId) return [];
            const school = care.schoolAuthorities?.find((source) => source.childId === childId);
            const plan = !staleCare.has(childId)
              ? care.carePlanFences?.find((source) => source.childId === childId)
              : undefined;
            const caregiver =
              plan && care.caregiverFences?.find((source) => source.childId === childId);
            const onCall =
              rotaBound && verifiedRota && rotaReceipt
                ? { binding: rotaReceipt.binding, expiresAt: rotaReceipt.expiresAt }
                : undefined;
            if (!school || (careGap && (!plan || (rotaBound && !onCall)))) return [];
            return [
              {
                index,
                cardId: `${closure ? 'school-closure' : schoolBreakCoverageKind}:${key}`,
                school,
                ...(plan ? { plan } : {}),
                ...(caregiver ? { caregiver: caregiver.source } : {}),
                ...(onCall ? { onCall } : {}),
                expiresAt: care.expiresAt,
              },
            ];
          })
        : [];
    // Count the same authorized, distinct findings that compete for a slot.
    // A title containing “overlaps” does not establish the source of a row.
    const conflictProduced = items.filter((row) => row.calendarConflict).length;
    const onCallProduced = items.filter(({ onCall }) => onCall).length;
    const eligibleSchool = fullReview && store ? schoolCandidatesFor(items) : [];
    const schoolProduced = (['school-day-change', schoolBreakCoverageKind] as const).map(
      (kind) => ({
        kind,
        produced: eligibleSchool.filter(({ cardId }) => schoolCareRatingKind(cardId) === kind)
          .length,
      }),
    );
    if (!lead && items.length > weeklyReviewItemLimit) {
      items.sort((a, b) => weeklyCarePriority(b, at) - weeklyCarePriority(a, at));
      items.splice(weeklyReviewItemLimit);
    }
    const today = ownerLocalDay(timeZone, at);
    const dueRenewals = renewals.filter(({ day, key }) => day === today && !seen.has(key));
    // Sunday has no second T−3 slot. Give the renewal section the same
    // bound as a weekday reminder, without displacing additional logistics.
    const sunday = today === scheduledReviewDay;
    const renewalCapacity = sunday
      ? weeklyRenewalSectionLimit
      : Math.max(0, weeklyReviewItemLimit - items.length);
    if (sunday && dueRenewals.length && items.length === weeklyReviewItemLimit) {
      const deferrable = items.findLastIndex(({ timeSensitiveCare }) => !timeSensitiveCare);
      if (deferrable >= 0) items.splice(deferrable, 1);
    }
    const covered = complete && bindings.calendar && !expiredSources && !stalePickup;
    const eligibleShipping =
      covered || items.length ? shipping.filter(({ key }) => !seen.has(key)) : [];
    const birthdays = eligibleShipping.slice(0, weeklyBirthdayShippingSectionLimit);
    const currentRenewals = dueRenewals.slice(0, renewalCapacity);
    const holidayItem =
      bindings.holiday && holiday?.leadDay === ownerLocalDay(timeZone, at) ? holiday : null;
    const reviewTitle = reminder
      ? 'School break care reminder'
      : lead
        ? 'School break coverage'
        : 'Weekly review';
    const title = `${reviewTitle} · ${monday} to ${lastDay}`;
    const limitations = [
      partialCalendar || !bindings.calendar ? 'Some calendars could not be checked.' : '',
      partialCare || expiredSources ? 'Some care coverage could not be verified.' : '',
      partialRota ? 'On-call duty could not be verified.' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const card = {
      kind: 'briefing',
      id: renewalOnly ? `weekly-renewal:${agentId}:${scope}` : `${cursor}:${scope}`,
      ...(lead ? {} : { review: 'weekly' }),
      date: `${monday} to ${lastDay}`,
      timeZone,
      lead: limitations,
      sections: [
        ...(!renewalOnly
          ? [
              {
                type: 'attention',
                title: 'Week-ahead logistics',
                items: items.map(({ title, detail }) => ({ title, detail })),
              },
            ]
          : []),
        ...(holidayItem
          ? [
              {
                type: 'upcoming',
                title: 'Holiday shipping',
                items: [
                  {
                    title: holidayItem.title,
                    detail: holidayItem.detail,
                    source: holidayItem.source,
                  },
                ],
              },
            ]
          : []),
        ...(currentRenewals.length
          ? [
              {
                type: 'upcoming',
                title: weeklyRenewalSectionTitle,
                items: currentRenewals.map(({ title, detail, source }) => ({
                  title,
                  detail,
                  source,
                })),
              },
            ]
          : []),
        ...(birthdays.length
          ? [
              {
                type: 'upcoming',
                title: 'Birthday shipping',
                items: birthdays.map(({ title, detail, source }) => ({ title, detail, source })),
              },
            ]
          : []),
      ],
    };
    const parts = (
      lead
        ? items.map(({ key, title, detail, closure }) => ({
            ...card,
            id: `${closure ? 'school-closure' : schoolBreakCoverageKind}:${key}`,
            sections: [
              { type: 'attention', title: 'School break coverage', items: [{ title, detail }] },
            ],
          }))
        : [card]
    ).map((data) => ({ type: 'data-card', data }));
    const schoolLeadCandidates = schoolCandidatesFor(items);
    const schoolCapacity = schoolProduced.flatMap(({ kind, produced }) =>
      produced
        ? [
            {
              kind,
              produced,
              selected: schoolLeadCandidates.filter(
                ({ cardId }) => schoolCareRatingKind(cardId) === kind,
              ).length,
            },
          ]
        : [],
    );
    const conflictIndices = items.flatMap((row, index) => (row.calendarConflict ? [index] : []));
    const logistics =
      fullReview && store
        ? weeklyLogisticsRows(parts, task.id).filter(
            ({ kind, index }) => kind !== 'weekly-on-call' || items[index]?.onCall,
          )
        : [];
    return {
      birthdays,
      birthdayShippingCandidatesProduced: eligibleShipping.length,
      onCallProduced,
      conflictProduced,
      conflictIndices,
      schoolCapacity,
      logistics,
      // The rota alone cannot authorize feedback about additional care details.
      onCallRatingKeys: logistics.flatMap(({ kind, index, momentKey }) =>
        kind === 'weekly-on-call' && !items[index]?.timeSensitiveCare ? [momentKey] : [],
      ),
      renewals: currentRenewals,
      renewalCandidatesProduced: dueRenewals.length,
      renewalCapacity,
      holidayItem,
      schoolExpiresAt: currentSchool.map(({ expiresAt }) => expiresAt),
      receiptKeys: items.filter(({ careGap, closure }) => careGap || closure).map(({ key }) => key),
      complete: covered && !partialRota,
      vehicleCapacity: Math.max(0, weeklyReviewItemLimit - items.length - currentRenewals.length),
      decision: {
        week: scope,
        ...(store &&
          conflictProduced && {
            conflictCounts: weeklyConflictReceipt(
              task.id,
              conflictProduced,
              conflictIndices,
              items,
            ),
          }),
        messageId:
          items.length || birthdays.length || currentRenewals.length || holidayItem
            ? randomUUID()
            : null,
        delivered: [
          ...seen,
          ...items.map(({ key }) => key),
          ...birthdays.map(({ key }) => key),
          ...currentRenewals.map(({ key }) => key),
        ].slice(-84),
      },
      text: [
        title,
        limitations,
        ...[...items, ...birthdays, ...currentRenewals, ...(holidayItem ? [holidayItem] : [])].map(
          (item) => `${item.title}. ${item.detail}`,
        ),
      ]
        .filter(Boolean)
        .join('\n'),
      parts,
      schoolLeadCandidates,
    };
  }

  function assertWriteCurrent(
    draft: ReturnType<typeof prepare>,
    bindings: ReturnType<typeof currentBindings>,
    at: Date,
  ) {
    const writeAt = clock();
    const day = ownerLocalDay(timeZone, writeAt);
    const rotaExpiry = rotaReceipt ? Date.parse(rotaReceipt.expiresAt) : 0;
    if (
      windowFor(timeZone, writeAt)?.scope !== scope ||
      renewalDayChanged(writeAt) ||
      (draft.renewals.length > 0 && !mayReadRenewalMail?.()) ||
      (careCurrent && care && care.expiresAt > at && care.expiresAt <= writeAt) ||
      (bindings.rota && rotaExpiry > +at && rotaExpiry <= +writeAt) ||
      draft.schoolExpiresAt.some((expiresAt) => expiresAt <= writeAt) ||
      (draft.holidayItem && draft.holidayItem.leadDay !== day) ||
      draft.birthdays.some(({ source }) => source.due < day)
    )
      throw new WeeklyReviewEvidenceExpired();
    return day;
  }

  let includeVehicleActivity = checkVehicle;
  let auditOperationFailed = false;
  let auditWritesQueued = false;
  const writeWasRejected = (error: unknown) =>
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 3 || error.code === 7 || error.code === 9);
  function publishFirestore<T>(
    firestore: InstallationStore,
    operation: (
      tx: Transaction,
      includeAudit: boolean,
      traceProductRejection: boolean,
    ) => Promise<T>,
  ) {
    const run = async (includeAudit: boolean, traceProductRejection = false) => {
      const attempt = () =>
        firestore.db.runTransaction((tx) => {
          auditOperationFailed = false;
          auditWritesQueued = false;
          rejectedRenewals = [];
          return operation(tx, includeAudit, traceProductRejection);
        });
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof VehicleActivityReadFailed) || !includeVehicleActivity) throw error;
        includeVehicleActivity = false;
        return attempt();
      }
    };
    return run(true).catch((error: unknown) => {
      const rejectedWithAuditWrites = auditWritesQueued && writeWasRejected(error);
      if (!auditOperationFailed && !rejectedWithAuditWrites) throw error;
      // Retry through fresh privacy, source and deduplication checks only after a known abort.
      return run(false, Boolean(rejectedWithAuditWrites));
    });
  }

  const publication = store
    ? publishFirestore(store, async (tx, includeAudit, traceProductRejection) => {
        const ownerRef = store.doc('agents', agentId);
        const scheduleRef = store.doc('schedules', scheduleId);
        const cursorRef = store.doc('maintenanceCursors', cursor);
        const [ownerRow, scheduleRow, privacy, cursorRow] = await tx.getAll(
          ownerRef,
          scheduleRef,
          store.doc('privacyErasureJobs', agentId),
          ...(renewalOnly ? [] : [cursorRef]),
        );
        let at = clock();
        if (
          !current(
            decodeRecord<Records['schedules'] | undefined>(scheduleRow?.data()),
            ownerRow?.get('timezone'),
            at,
          ) ||
          (privacy?.exists
            ? typeof fence === 'string' ||
              !privacy.updateTime ||
              !fence?.isEqual(privacy.updateTime)
            : fence !== null)
        )
          return null;
        const previous = readDecision(cursorRow?.get('cursor'));
        if (previous?.week === scope) return previous;
        if (previous && previous.week > scope) return null;
        const [staleCare, staleSchools, staleCaregivers] = await Promise.all([
          staleChildren(care?.carePlanFences, (binding) =>
            binding.ownerId === agentId && binding.weekStart === monday
              ? firestoreWeeklyCareCurrent(tx, store, binding, at)
              : Promise.resolve(false),
          ),
          staleChildren(care?.schoolAuthorities, (binding) =>
            binding.ownerId === agentId
              ? firestoreSchoolCareCurrent(tx, store, binding)
              : Promise.resolve(false),
          ),
          staleChildren(care?.caregiverFences, ({ source }) =>
            firestoreCaregiverCoverageCurrent(tx, store, agentId, source, at),
          ),
        ]);
        for (const childId of staleCaregivers) staleCare.add(childId);
        const refs = receiptKeys.map((key) =>
          store.doc('maintenanceCursors', schoolCareDeliveryReceiptName(agentId, key)),
        );
        const receipts = refs.length ? await tx.getAll(...refs) : [];
        const receivedNames = new Set(receipts.map((row) => row.get('name')));
        const received = new Set(
          receiptKeys.filter((key) =>
            receivedNames.has(schoolCareDeliveryReceiptName(agentId, key)),
          ),
        );
        const boundSchool = [];
        for (const item of schoolEvidence) {
          if (
            await firestoreSchoolPickupCurrent(tx, store, agentId, {
              ...item,
              source: { calendarId: item.calendarId },
            })
          )
            boundSchool.push(item);
        }
        const weeklyCurrent =
          !renewalScheduleId ||
          weeklyAuthority(
            decodeRecord<Records['schedules'] | undefined>(
              (await tx.get(store.doc('schedules', renewalScheduleId))).data(),
            ),
          );
        const currentRenewals =
          weeklyCurrent &&
          observedRenewals?.grant &&
          observedRenewals.items.length &&
          mayReadRenewalMail?.()
            ? await firestoreWeeklyRenewals(
                store,
                renewalOwner,
                grantKey,
                clock(),
                tx,
                observedRenewals.grant,
              )
            : null;
        const matching = retainWeeklyRenewals(
          observedRenewals?.items ?? [],
          currentRenewals?.items ?? [],
        );
        const priorRenewals = matching.length
          ? await tx.getAll(
              ...matching.map(({ key }) => store.doc('maintenanceCursors', renewalReceipt(key))),
            )
          : [];
        const renewals = matching.filter((_, index) => !priorRenewals[index]?.exists);
        const birthdayRows = fullReview ? await firestoreWeeklyBirthdays(store, tx, agentId) : [];
        const shippingObservedAt = clock();
        const candidates = shippingFindings(birthdayRows, shippingObservedAt);
        const shipping = [];
        for (let start = 0; start < candidates.length; start += 200) {
          const batch = candidates.slice(start, start + 200);
          const prior = await tx.getAll(
            ...batch.map(({ key }) => store.doc('maintenanceCursors', shippingReceipt(key))),
          );
          shipping.push(...batch.filter((_, index) => !prior[index]?.exists));
        }
        const bindings = currentBindings(
          rotaReceipt || calendar?.selection || holiday
            ? await readFirestoreHouseholdCalendarInTransaction(tx, store, agentId)
            : null,
        );
        const candidate = prepare(
          previous,
          clock(),
          staleCare,
          staleSchools,
          received,
          bindings,
          boundSchool,
          shipping,
          renewals,
        );
        const vehicleAt = checkVehicle ? clock() : null;
        const { cards: service, produced: vehicleProduced } = vehicleAt
          ? await firestoreVehicleCards(
              store,
              tx,
              agentId,
              vehicleAt,
              candidate.vehicleCapacity,
              includeVehicleActivity && ownerLocalDay(timeZone, vehicleAt) === scheduledReviewDay,
            )
          : { cards: [], produced: undefined };
        const notices = new FirestoreOwnerNoticeRepository(store, agentId);
        const destination =
          candidate.decision.messageId || service.length
            ? await notices.prepareNoticeInTransaction(tx, task.id)
            : null;
        const auditContext =
          includeAudit && auditAttempt
            ? renewalPublicationContext(
                await renewalAuditContext(store, tx, task).catch((error: unknown) => {
                  auditOperationFailed = true;
                  throw error;
                }),
                scheduleId,
                grantKey,
                publicationDay,
              )
            : null;
        const audit =
          auditContext &&
          auditContext.authority.grant.revision ===
            auditAttempt?.context.authority.grant.revision &&
          auditContext.authority.grant.renewalGrantRevision === currentRenewals?.grant
            ? auditContext
            : null;
        at = clock();
        if (renewalDayChanged(at)) throw new WeeklyReviewEvidenceExpired();
        if (windowFor(timeZone, at)?.scope !== scope) return null;
        const draft = prepare(
          previous,
          at,
          staleCare,
          staleSchools,
          received,
          bindings,
          boundSchool,
          shipping,
          renewals,
        );
        const { decision: next, text, parts } = draft;
        const vehicle = service.slice(0, draft.vehicleCapacity);
        if (vehicle.length && !next.messageId) next.messageId = randomUUID();
        if (!next.messageId && !draft.complete) return null;
        if (next.messageId) {
          if (!destination) throw new Error('Weekly review conversation unavailable');
          const writeDay = assertWriteCurrent(draft, bindings, at);
          if (audit || traceProductRejection) rejectedRenewals = draft.renewals;
          // The Monday catch-up shares space with logistics. At zero slots there
          // is no selected renewal to trigger the normal write-time access check.
          // In that case omit optional counts if access was withdrawn.
          const catchUp = fullReview && writeDay !== scheduledReviewDay;
          const reportRenewals =
            draft.renewals.length > 0 ||
            (catchUp &&
              draft.renewalCandidatesProduced > 0 &&
              draft.renewalCapacity === 0 &&
              currentRenewals?.grant &&
              mayReadRenewalMail?.());
          // A holiday finding exists only for one approved pair. Unlike birthday
          // shipping, multiple matches are ambiguous, never a capacity hold.
          const holidayKey =
            draft.holidayItem && Date.parse(draft.holidayItem.source.cutoff.start) > +at
              ? draft.logistics.find(({ kind }) => kind === 'weekly-holiday-shipping')?.momentKey
              : undefined;
          notices.appendNoticeInTransaction(tx, destination, {
            id: next.messageId,
            text,
            taskId: task.id,
            extraParts: [
              ...parts,
              ...vehicle.map(serviceCard),
              ...(!lead
                ? [
                    weeklyReviewPublicationWitness(
                      task.id,
                      occurrenceId,
                      draft.renewals.map(({ key }) => key),
                      {
                        renewalCandidates: reportRenewals
                          ? {
                              messageId: next.messageId,
                              produced: draft.renewalCandidatesProduced,
                              ...(catchUp ? { catchUpSlots: draft.renewalCapacity } : {}),
                            }
                          : undefined,
                        birthdayShippingCandidates:
                          fullReview &&
                          draft.birthdays.length > 0 &&
                          ownerLocalDay(timeZone, shippingObservedAt) ===
                            ownerLocalDay(timeZone, clock())
                            ? {
                                messageId: next.messageId,
                                produced: draft.birthdayShippingCandidatesProduced,
                              }
                            : undefined,
                        conflictCandidates: draft.conflictProduced
                          ? {
                              messageId: next.messageId,
                              produced: draft.conflictProduced,
                              indices: draft.conflictIndices,
                            }
                          : undefined,
                        onCallCandidates:
                          fullReview && draft.onCallProduced > 0
                            ? {
                                messageId: next.messageId,
                                produced: draft.onCallProduced,
                                selected: draft.logistics.filter(
                                  ({ kind }) => kind === 'weekly-on-call',
                                ).length,
                              }
                            : undefined,
                        schoolCandidates: draft.schoolCapacity.length
                          ? { messageId: next.messageId, kinds: draft.schoolCapacity }
                          : undefined,
                        holidayShippingCandidates: holidayKey
                          ? { messageId: next.messageId, produced: 1, momentKey: holidayKey }
                          : undefined,
                        vehicleCandidates:
                          vehicleProduced &&
                          ownerLocalDay(timeZone, at) === scheduledReviewDay &&
                          writeDay === scheduledReviewDay &&
                          vehicle.length === Math.min(vehicleProduced, draft.vehicleCapacity)
                            ? {
                                messageId: next.messageId,
                                produced: vehicleProduced,
                                selected: vehicle.length,
                              }
                            : undefined,
                      },
                    ),
                  ]
                : []),
            ],
            ...(draft.conflictIndices.length &&
            calendar?.selection?.connectionId &&
            calendar.selection.revision &&
            bindings.calendar &&
            privacy
              ? {
                  weeklyConflictRating: {
                    task,
                    connectionId: calendar.selection.connectionId,
                    revision: calendar.selection.revision,
                    privacy,
                  },
                }
              : {}),
            ...(vehicle.length ? { weeklyVehicleRating: { task, candidates: vehicle } } : {}),
            ...(draft.renewals.length && currentRenewals?.grant && weeklySchedule
              ? {
                  weeklyRenewalRating: {
                    task,
                    grant: { scheduleId: weeklySchedule.id, revision: currentRenewals.grant },
                    rows: draft.renewals.map(({ key, fence }) => ({
                      cardId: key,
                      source: {
                        signalId: fence.signalId,
                        sourceId: fence.sourceId,
                        revision: fence.revision,
                      },
                    })),
                  },
                }
              : {}),
            ...(draft.schoolLeadCandidates.length
              ? {
                  schoolLeadRating: {
                    task,
                    candidates: draft.schoolLeadCandidates,
                    combined: !lead,
                    ...(lead ? { noModelLeadDays: leadDays } : {}),
                  },
                }
              : {}),
            ...(holidayKey && initialHolidayAuthority && !lead
              ? {
                  weeklyHolidayShippingRating: {
                    task,
                    cardId: holidayKey,
                    connection: initialHolidayAuthority.connection,
                    revision: initialHolidayAuthority.revision,
                  },
                }
              : {}),
            ...(rotaReceipt && draft.onCallRatingKeys.length
              ? {
                  weeklyOnCallRating: {
                    task,
                    cardIds: draft.onCallRatingKeys,
                    binding: rotaReceipt.binding,
                    expiresAt: rotaReceipt.expiresAt,
                  },
                }
              : {}),
            ...(fullReview && draft.birthdays.length
              ? {
                  weeklyBirthdayShippingRating: {
                    task,
                    sourceRevisions: new Map(
                      birthdayRows.map((row) => [row.id, shippingLeadRevision(row)]),
                    ),
                  },
                }
              : {}),
            now: at,
          });
        }
        if (next.messageId) {
          for (const { kind, momentKey } of draft.logistics) {
            const id = proactiveMomentDocumentId(agentId, momentKey);
            tx.create(store.doc('proactiveMoments', id), {
              id,
              agentId,
              kind,
              momentKey,
              messageId: next.messageId,
              deliveredAt: at,
              summary: 'Weekly Review logistics',
              pinged: false,
            } satisfies Records['proactiveMoments']);
          }
          for (const { key } of draft.renewals) {
            const name = renewalReceipt(key);
            tx.create(store.doc('maintenanceCursors', name), {
              name,
              cursor: next.messageId,
              updatedAt: at,
            });
          }
          for (const { key } of draft.birthdays) {
            const name = shippingReceipt(key);
            tx.create(store.doc('maintenanceCursors', name), {
              name,
              cursor: next.messageId,
              updatedAt: at,
            });
          }
          for (const key of draft.receiptKeys) {
            const name = schoolCareDeliveryReceiptName(agentId, key);
            tx.create(store.doc('maintenanceCursors', name), {
              name,
              cursor: next.messageId,
              updatedAt: at,
            });
          }
        }
        if (audit && auditAttempt && next.messageId && draft.renewals.length) {
          try {
            const saved = renewalAuditResult(
              audit,
              publicationDay,
              auditAttempt.attempt,
              'saved',
              at,
              draft.renewals,
              next.messageId,
            );
            appendRenewalAudit(store, tx, audit, saved.key, saved.evidence);
            const held = renewals
              .filter(({ day }) => day === publicationDay)
              .slice(draft.renewals.length, draft.renewals.length + 30);
            if (held.length) {
              const result = renewalAuditResult(
                audit,
                publicationDay,
                auditAttempt.attempt,
                'held-capacity',
                at,
                held,
              );
              appendRenewalAudit(store, tx, audit, result.key, result.evidence);
            }
            auditWritesQueued = true;
          } catch (error) {
            auditOperationFailed = true;
            throw error;
          }
        }
        if (next.messageId)
          for (const candidate of vehicle) {
            const id = vehicleMomentId(agentId, candidate.key);
            tx.create(store.doc('proactiveMoments', id), {
              id,
              ...vehicleMoment(agentId, candidate, at),
              messageId: next.messageId,
            });
          }
        if (!renewalOnly)
          tx.set(cursorRef, { name: cursor, cursor: JSON.stringify(next), updatedAt: at });
        return next;
      })
    : deps.db.transaction(async (tx) => {
        if ((await lockPostgresPrivacyObservationFence(tx, agentId)) !== fence) return null;
        const [ownerRow] = await tx.select().from(agents).where(eq(agents.id, agentId));
        const [scheduleRow] = await tx
          .select()
          .from(schedules)
          .where(eq(schedules.id, scheduleId))
          .for('share');
        const [cursorRow] = renewalOnly
          ? []
          : await tx.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, cursor));
        let at = clock();
        if (!current(scheduleRow, ownerRow?.timezone, at)) return null;
        const previous = readDecision(cursorRow?.cursor);
        if (previous?.week === scope) return previous;
        if (previous && previous.week > scope) return null;
        const staleCare = await staleChildren(care?.carePlanFences, (binding) =>
          binding.ownerId === agentId && binding.weekStart === monday
            ? postgresWeeklyCareCurrent(tx as unknown as Db, binding, at)
            : Promise.resolve(false),
        );
        const staleSchools = await staleChildren(care?.schoolAuthorities, (binding) =>
          binding.ownerId === agentId
            ? postgresSchoolCareCurrent(tx as unknown as Db, binding)
            : Promise.resolve(false),
        );
        const staleCaregivers = await staleChildren(care?.caregiverFences, ({ source }) =>
          postgresCaregiverCoverageCurrent(tx as unknown as Db, agentId, source, at),
        );
        for (const childId of staleCaregivers) staleCare.add(childId);
        const priorReceipts = receiptKeys.length
          ? await tx
              .select({ name: maintenanceCursors.name })
              .from(maintenanceCursors)
              .where(
                inArray(
                  maintenanceCursors.name,
                  receiptKeys.map((key) => schoolCareDeliveryReceiptName(agentId, key)),
                ),
              )
          : [];
        const receivedNames = new Set(priorReceipts.map(({ name }) => name));
        const received = new Set(
          receiptKeys.filter((key) =>
            receivedNames.has(schoolCareDeliveryReceiptName(agentId, key)),
          ),
        );
        const boundSchool = [];
        for (const item of schoolEvidence) {
          if (
            await postgresSchoolPickupCurrent(tx as unknown as Db, agentId, {
              ...item,
              source: { calendarId: item.calendarId },
            })
          )
            boundSchool.push(item);
        }
        const weeklyCurrent =
          !renewalScheduleId ||
          weeklyAuthority(
            (
              await tx
                .select()
                .from(schedules)
                .where(eq(schedules.id, renewalScheduleId))
                .for('share')
            )[0],
          );
        const currentRenewals =
          weeklyCurrent &&
          observedRenewals?.grant &&
          observedRenewals.items.length &&
          mayReadRenewalMail?.()
            ? await postgresWeeklyRenewals(
                tx,
                renewalOwner,
                grantKey,
                clock(),
                observedRenewals.grant,
              )
            : null;
        const matching = retainWeeklyRenewals(
          observedRenewals?.items ?? [],
          currentRenewals?.items ?? [],
        );
        const priorRenewals = matching.length
          ? await tx
              .select({ name: maintenanceCursors.name })
              .from(maintenanceCursors)
              .where(
                inArray(
                  maintenanceCursors.name,
                  matching.map(({ key }) => renewalReceipt(key)),
                ),
              )
          : [];
        const deliveredRenewals = new Set(priorRenewals.map(({ name }) => name));
        const renewals = matching.filter(({ key }) => !deliveredRenewals.has(renewalReceipt(key)));
        const birthdayRows = fullReview ? await postgresWeeklyBirthdays(tx, agentId) : [];
        const candidates = shippingFindings(birthdayRows, clock());
        const prior = candidates.length
          ? await tx
              .select({ name: maintenanceCursors.name })
              .from(maintenanceCursors)
              .where(
                inArray(
                  maintenanceCursors.name,
                  candidates.map(({ key }) => shippingReceipt(key)),
                ),
              )
          : [];
        const saved = new Set(prior.map(({ name }) => name));
        const shipping = candidates.filter(({ key }) => !saved.has(shippingReceipt(key)));
        const bindings = currentBindings(
          rotaReceipt || calendar?.selection || holiday
            ? await readLockedPostgresHouseholdCalendar(tx as unknown as Db, agentId)
            : null,
        );
        const candidate = prepare(
          previous,
          clock(),
          staleCare,
          staleSchools,
          received,
          bindings,
          boundSchool,
          shipping,
          renewals,
        );
        const service = !checkVehicle
          ? []
          : await sqlVehicleCards(tx, agentId, clock(), candidate.vehicleCapacity);
        const [primary] =
          candidate.decision.messageId || service.length
            ? await tx
                .select({ id: conversations.id })
                .from(conversations)
                .where(
                  and(
                    eq(conversations.agentId, agentId),
                    eq(conversations.channel, 'chat'),
                    eq(conversations.isPrimary, true),
                    isNull(conversations.archivedAt),
                  ),
                )
                .for('update')
            : [];
        at = clock();
        if (renewalDayChanged(at)) throw new WeeklyReviewEvidenceExpired();
        if (windowFor(timeZone, at)?.scope !== scope) return null;
        const draft = prepare(
          previous,
          at,
          staleCare,
          staleSchools,
          received,
          bindings,
          boundSchool,
          shipping,
          renewals,
        );
        const { decision: next, text, parts } = draft;
        const vehicle = service.slice(0, draft.vehicleCapacity);
        if (vehicle.length && !next.messageId) next.messageId = randomUUID();
        if (!next.messageId && !draft.complete) return null;
        if (next.messageId) {
          const destination =
            primary ??
            (
              await tx
                .insert(conversations)
                .values({
                  agentId,
                  channel: 'chat',
                  trust: 'owner',
                  title: 'Weekly review',
                })
                .returning({ id: conversations.id })
            )[0];
          if (!destination) throw new Error('Weekly review conversation unavailable');
          assertWriteCurrent(draft, bindings, at);
          await tx.insert(messages).values({
            id: next.messageId,
            conversationId: destination.id,
            taskId: task.id,
            role: 'assistant',
            origin: 'assistant',
            text,
            parts: [{ type: 'text', text }, ...parts, ...vehicle.map(serviceCard)],
            createdAt: at,
          });
          await tx
            .update(conversations)
            .set({ updatedAt: at })
            .where(eq(conversations.id, destination.id));
        }
        if (draft.renewals.length && next.messageId) {
          await tx.insert(maintenanceCursors).values(
            draft.renewals.map(({ key }) => ({
              name: renewalReceipt(key),
              cursor: next.messageId,
              updatedAt: at,
            })),
          );
        }
        if (draft.birthdays.length && next.messageId) {
          await tx.insert(maintenanceCursors).values(
            draft.birthdays.map(({ key }) => ({
              name: shippingReceipt(key),
              cursor: next.messageId,
              updatedAt: at,
            })),
          );
        }
        if (draft.receiptKeys.length && next.messageId) {
          await tx.insert(maintenanceCursors).values(
            draft.receiptKeys.map((key) => ({
              name: schoolCareDeliveryReceiptName(agentId, key),
              cursor: next.messageId,
              updatedAt: at,
            })),
          );
        }
        if (vehicle.length) {
          await tx
            .insert(proactiveMoments)
            .values(vehicle.map((candidate) => vehicleMoment(agentId, candidate, at)));
        }
        const values = { cursor: JSON.stringify(next), updatedAt: at };
        if (!renewalOnly)
          await tx
            .insert(maintenanceCursors)
            .values({ name: cursor, ...values })
            .onConflictDoUpdate({
              target: maintenanceCursors.name,
              set: values,
            });
        return next;
      });
  const decision = await publication.catch(async (error: unknown) => {
    // Firestore explicitly rejected the atomic write. An ambiguous outcome stays unresolved.
    if (store && auditAttempt && rejectedRenewals.length && writeWasRejected(error)) {
      await appendRenewalAuditRollback(
        store,
        task,
        auditAttempt.context,
        publicationDay,
        auditAttempt.attempt,
        rejectedRenewals,
      ).catch(() => undefined);
    }
    if (!(error instanceof WeeklyReviewEvidenceExpired)) throw error;
    rejectedWrite = true;
    return null;
  });
  if (decision) return result(decision);
  const retryAt = new Date(clock().getTime() + 15 * 60_000);
  if ((!complete || rejectedWrite) && windowFor(timeZone, retryAt)?.scope === scope)
    return { done: false, summary: 'Weekly review waiting for source coverage', runAfter: retryAt };
  return { done: true, summary: 'Weekly review withheld (source or permission unavailable)' };
}
