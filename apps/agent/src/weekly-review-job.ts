import { createHash, randomUUID } from 'node:crypto';
import {
  type BriefingCalendarReader,
  careLeadWindow,
  findConflicts,
  ownerNoticeObservationFence,
  weeklyReviewWindow,
} from '@assistant/core';
import type { CareCoverageDay, CareWeekRequest } from '@assistant/core/proactive/care-coverage';
import {
  agents,
  conversations,
  type Db,
  lockPostgresPrivacyObservationFence,
  maintenanceCursors,
  messages,
  postgresSchoolCareCurrent,
  postgresSchoolPickupCurrent,
  postgresWeeklyCareCurrent,
  readLockedPostgresHouseholdCalendar,
  schedules,
  type TaskRow,
} from '@assistant/db';
import {
  decodeRecord,
  FirestoreOwnerNoticeRepository,
  firestoreSchoolCareCurrent,
  firestoreSchoolPickupCurrent,
  firestoreWeeklyCareCurrent,
  readFirestoreHouseholdCalendarInTransaction,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  CARE_LEAD_SCHEDULE,
  isCareLeadSchedule,
  isWeeklyReviewSchedule,
  ownerLocalDay,
  type Records,
  type SchoolCareAuthority,
  type WeeklyCarePlanFence,
} from '@assistant/persistence';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentDeps } from './deps.js';
import type { WeeklySchoolReader } from './school-dismissal.js';
import {
  firestoreWeeklyBirthdays,
  postgresWeeklyBirthdays,
  type WeeklyBirthdayShippingFinding,
  weeklyBirthdayShippingFindings,
  weeklyBirthdayShippingReceipt,
} from './weekly-birthday-shipping.js';
import { holidayShippingAuthority, readHolidayShipping } from './weekly-holiday-shipping.js';

/** C7 supplies assessed intervals and a current, owner-scoped evidence witness. */
export interface WeeklyCareCoverage {
  days: readonly CareCoverageDay[];
  revision: string;
  carePlanFences?: WeeklyCarePlanFence[];
  schoolAuthorities?: SchoolCareAuthority[];
  expiresAt: Date;
  isCurrent(now: Date): Promise<boolean>;
}

type ReadCare = (request: CareWeekRequest) => Promise<WeeklyCareCoverage | null>;
type Finding = {
  key: string;
  title: string;
  detail: string;
  childId?: string;
  careGap?: true;
  closure?: true;
};
type Decision = { week: string; messageId: string | null; delivered: string[] };

function findingKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Keep Stack delivery receipts out of the pulse pacing ledger.
function careReceiptName(agentId: string, key: string) {
  return `school-care-delivery:${agentId}:${key}`;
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

class WeeklyPickupExpired extends Error {}

export async function weeklyReviewJob(
  deps: Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>,
  task: TaskRow,
  clock: () => Date,
  calendarReader: BriefingCalendarReader | undefined,
  readCare?: ReadCare,
  readSchool?: WeeklySchoolReader,
) {
  const trigger = task.trigger as {
    source?: string;
    payload?: { schedule?: string; scheduleId?: string; occurrenceId?: string };
  };
  const { schedule: scheduleName, scheduleId, occurrenceId } = trigger.payload ?? {};
  const lead = scheduleName === CARE_LEAD_SCHEDULE.name;
  const windowFor = lead
    ? (zone: string, at: Date) => {
        const leadWindow = careLeadWindow(zone, at);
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
        const weekly = weeklyReviewWindow(zone, at);
        return weekly && { ...weekly, scope: weekly.monday, breakStart: null };
      };
  const inactive = { done: true, summary: 'Weekly review skipped (stale or disabled occurrence)' };
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.conversationId ||
    trigger.source !== 'schedule' ||
    (!lead && scheduleName !== 'weekly-review') ||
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
    (lead ? isCareLeadSchedule(schedule) : isWeeklyReviewSchedule(schedule)) &&
    schedule.lastRunAt !== null &&
    schedule.lastRunAt >= window.dueAt &&
    schedule.nextRunAt !== null &&
    schedule.nextRunAt > window.dueAt &&
    zone === timeZone &&
    windowFor(timeZone, at)?.scope === window.scope;

  const cursor = `${lead ? 'school-care-lead-v1' : 'weekly-review-v1'}:${agentId}`;
  const schedule = store
    ? decodeRecord<Records['schedules'] | undefined>(
        (await store.doc('schedules', scheduleId).get()).data(),
      )
    : (await deps.db.select().from(schedules).where(eq(schedules.id, scheduleId)))[0];
  if (!current(schedule, timeZone, now)) return inactive;
  const old = readDecision(
    store
      ? (await store.doc('maintenanceCursors', cursor).get()).get('cursor')
      : (
          await deps.db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, cursor))
        )[0]?.cursor,
  );
  const result = (decision: Decision) => ({
    done: true,
    summary: decision.messageId ? 'Weekly review saved' : 'Weekly review quiet',
  });
  if (old?.week === window.scope) return result(old);

  const fence = store
    ? await readPrivacyErasureFence(store, agentId)
    : await ownerNoticeObservationFence(deps.db, agentId);
  const [calendar, care] = await Promise.all([
    (lead ? undefined : calendarReader)?.({
      agentId,
      timeMin: new Date(Math.max(+window.start, +now)),
      timeMax: window.end,
    }).catch(() => null),
    readCare?.({ ownerId: agentId, weekStart: window.monday, timeZone, now }).catch(() => null),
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
  const leadDates = new Map<string, Set<string>>();
  if (lead && careCurrent && care && window.breakStart) {
    // Use the confirmed closure run in this saved plan's week. A later day of
    // the same closure must not generate a new two-week notice for its gaps.
    const children = new Set(
      [...(care.carePlanFences ?? []), ...(care.schoolAuthorities ?? [])].map(
        ({ childId }) => childId,
      ),
    );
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
  const careFindings =
    careCurrent && care
      ? care.days.flatMap((day): Finding[] => {
          if (lead && !leadDates.get(day.childId)?.has(day.date)) return [];
          const label = day.childLabel?.replace(/\s+/g, ' ').trim().slice(0, 80);
          const identify = (title: string) => (label ? `${label} · ${title}` : title);
          const gaps: Finding[] =
            day.coverage === 'uncovered'
              ? day.gaps
                  .filter((gap) => Date.parse(gap.end) > +now)
                  .map((gap) => ({
                    key: findingKey(['care', day.childId, gap.start, gap.end]),
                    childId: day.childId,
                    title: identify('Care coverage needed'),
                    ...(day.school === 'closed' ? { careGap: true as const } : {}),
                    detail: `${stamp(gap.start)} – ${stamp(gap.end)}. Confirm who can cover this time.`,
                  }))
              : [];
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
              detail: `${stamp(day.pickupAt)}.${detail}`,
            });
          }
          if (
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
            });
          }
          return gaps;
        })
      : [];
  const partialCalendar = Boolean(!lead && calendarReader && calendar?.complete !== true);
  const partialCare = Boolean(
    readCare && (!careCurrent || care?.days.some((day) => day.coverage === 'unverified')),
  );
  const complete = !partialCalendar && !partialCare;
  const { monday, lastDay, scope } = window;
  const receiptKeys = [
    ...new Set(
      careFindings.filter(({ careGap, closure }) => careGap || closure).map(({ key }) => key),
    ),
  ];

  // The final provider read precedes the transaction, which fences local authority and evidence age.
  const school = lead
    ? []
    : ((await readSchool?.({ ownerId: agentId, weekStart: monday, timeZone, now: clock() }).catch(
        () => [],
      )) ?? []);
  const schoolEvidence = school.filter(
    (item) => item.ownerId === agentId && item.weekStart === monday,
  );

  const initialHolidayAuthority =
    !lead && calendarReader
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
  let rejectedCareWrite = false;
  function prepare(
    previous: Decision | null,
    at: Date,
    staleCare: Set<string>,
    staleSchools: Set<string>,
    received: Set<string>,
    boundSchool: Awaited<ReturnType<WeeklySchoolReader>>,
    shipping: readonly WeeklyBirthdayShippingFinding[],
    hasHolidayAuthority: boolean,
  ) {
    const seen = new Set(previous?.delivered ?? []);
    const expiredCare = Boolean(care && care.expiresAt <= at);
    const expiredSources = expiredCare || staleCare.size > 0 || staleSchools.size > 0;
    rejectedCareWrite ||= expiredSources;
    const currentCare = expiredCare
      ? []
      : careFindings.flatMap((finding) => {
          const child = finding.childId;
          if (!child || staleSchools.has(child)) return [];
          if (!staleCare.has(child)) return [finding];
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
    const currentSchool = boundSchool.filter(
      ({ expiresAt, occurrences }) =>
        expiresAt > at && occurrences.every(({ pickupAt }) => Date.parse(pickupAt) > +at),
    );
    const stalePickup = schoolEvidence.length !== currentSchool.length;
    rejectedCareWrite ||= stalePickup;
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
          detail: item.childLabel.replace(/\s+/g, ' ').trim().slice(0, 80),
        },
      ];
    });
    const fresh = [...schoolFindings, ...calendarFindings, ...currentCare];
    const items = [...new Map(fresh.map((finding) => [finding.key, finding])).values()].filter(
      ({ key }) => !seen.has(key) && !received.has(key),
    );
    if (!lead) items.splice(7);
    const covered = complete && !expiredSources && !stalePickup;
    const birthdays =
      covered || items.length ? shipping.filter(({ key }) => !seen.has(key)).slice(0, 6) : [];
    const holidayItem =
      hasHolidayAuthority && holiday?.leadDay === ownerLocalDay(timeZone, at) ? holiday : null;
    const title = `${lead ? 'School break coverage' : 'Weekly review'} · ${monday} to ${lastDay}`;
    const limitations = [
      partialCalendar ? 'Some calendars could not be checked.' : '',
      partialCare || expiredSources ? 'Some care coverage could not be verified.' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const card = {
      kind: 'briefing',
      id: `${cursor}:${scope}`,
      ...(lead ? {} : { review: 'weekly' }),
      date: `${monday} to ${lastDay}`,
      timeZone,
      lead: limitations,
      sections: [
        {
          type: 'attention',
          title: 'Week-ahead logistics',
          items: items.map(({ title, detail }) => ({ title, detail })),
        },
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
            id: `${closure ? 'school-closure' : 'break-coverage'}:${key}`,
            sections: [
              { type: 'attention', title: 'School break coverage', items: [{ title, detail }] },
            ],
          }))
        : [card]
    ).map((data) => ({ type: 'data-card', data }));
    return {
      birthdays,
      holidayItem,
      schoolExpiresAt: currentSchool.map(({ expiresAt }) => expiresAt),
      receiptKeys: items.filter(({ careGap, closure }) => careGap || closure).map(({ key }) => key),
      complete: covered,
      decision: {
        week: scope,
        messageId: items.length || birthdays.length || holidayItem ? randomUUID() : null,
        delivered: [
          ...seen,
          ...items.map(({ key }) => key),
          ...birthdays.map(({ key }) => key),
        ].slice(-84),
      },
      text: [
        title,
        limitations,
        ...[...items, ...birthdays, ...(holidayItem ? [holidayItem] : [])].map(
          (item) => `${item.title}. ${item.detail}`,
        ),
      ]
        .filter(Boolean)
        .join('\n'),
      parts,
    };
  }

  const publication = store
    ? store.db.runTransaction(async (tx) => {
        const ownerRef = store.doc('agents', agentId);
        const scheduleRef = store.doc('schedules', scheduleId);
        const cursorRef = store.doc('maintenanceCursors', cursor);
        const [ownerRow, scheduleRow, cursorRow, privacy] = await tx.getAll(
          ownerRef,
          scheduleRef,
          cursorRef,
          store.doc('privacyErasureJobs', agentId),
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
        const [staleCare, staleSchools] = await Promise.all([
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
        ]);
        const refs = receiptKeys.map((key) =>
          store.doc('maintenanceCursors', careReceiptName(agentId, key)),
        );
        const receipts = refs.length ? await tx.getAll(...refs) : [];
        const receivedNames = new Set(receipts.map((row) => row.get('name')));
        const received = new Set(
          receiptKeys.filter((key) => receivedNames.has(careReceiptName(agentId, key))),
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
        const birthdayRows = lead ? [] : await firestoreWeeklyBirthdays(store, tx, agentId);
        const candidates = shippingFindings(birthdayRows, clock());
        const shipping = [];
        for (let start = 0; start < candidates.length; start += 200) {
          const batch = candidates.slice(start, start + 200);
          const prior = await tx.getAll(
            ...batch.map(({ key }) => store.doc('maintenanceCursors', shippingReceipt(key))),
          );
          shipping.push(...batch.filter((_, index) => !prior[index]?.exists));
        }
        const boundHoliday = Boolean(
          holiday &&
            holidayCurrent(
              (await readFirestoreHouseholdCalendarInTransaction(tx, store, agentId)).base,
            ),
        );
        at = clock();
        if (windowFor(timeZone, at)?.scope !== scope) return null;
        const draft = prepare(
          previous,
          at,
          staleCare,
          staleSchools,
          received,
          boundSchool,
          shipping,
          boundHoliday,
        );
        const { decision: next, text, parts } = draft;
        if (!next.messageId && !draft.complete) return null;
        if (next.messageId) {
          const notices = new FirestoreOwnerNoticeRepository(store, agentId);
          const destination = await notices.prepareNoticeInTransaction(tx, task.id);
          const writeAt = clock();
          if (
            windowFor(timeZone, writeAt)?.scope !== scope ||
            draft.schoolExpiresAt.some((expiresAt) => expiresAt <= writeAt) ||
            (draft.holidayItem && draft.holidayItem.leadDay !== ownerLocalDay(timeZone, writeAt)) ||
            draft.birthdays.some(({ source }) => source.due < ownerLocalDay(timeZone, writeAt))
          )
            throw new WeeklyPickupExpired();
          notices.appendNoticeInTransaction(tx, destination, {
            id: next.messageId,
            text,
            taskId: task.id,
            extraParts: parts,
            now: at,
          });
        }
        if (next.messageId) {
          for (const { key } of draft.birthdays) {
            const name = shippingReceipt(key);
            tx.create(store.doc('maintenanceCursors', name), {
              name,
              cursor: next.messageId,
              updatedAt: at,
            });
          }
          for (const key of draft.receiptKeys) {
            const name = careReceiptName(agentId, key);
            tx.create(store.doc('maintenanceCursors', name), {
              name,
              cursor: next.messageId,
              updatedAt: at,
            });
          }
        }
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
        const [cursorRow] = await tx
          .select()
          .from(maintenanceCursors)
          .where(eq(maintenanceCursors.name, cursor));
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
        const priorReceipts = receiptKeys.length
          ? await tx
              .select({ name: maintenanceCursors.name })
              .from(maintenanceCursors)
              .where(
                inArray(
                  maintenanceCursors.name,
                  receiptKeys.map((key) => careReceiptName(agentId, key)),
                ),
              )
          : [];
        const receivedNames = new Set(priorReceipts.map(({ name }) => name));
        const received = new Set(
          receiptKeys.filter((key) => receivedNames.has(careReceiptName(agentId, key))),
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
        const birthdayRows = lead ? [] : await postgresWeeklyBirthdays(tx, agentId);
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
        const boundHoliday = Boolean(
          holiday &&
            holidayCurrent(
              (await readLockedPostgresHouseholdCalendar(tx as unknown as Db, agentId)).base,
            ),
        );
        at = clock();
        if (windowFor(timeZone, at)?.scope !== scope) return null;
        const draft = prepare(
          previous,
          at,
          staleCare,
          staleSchools,
          received,
          boundSchool,
          shipping,
          boundHoliday,
        );
        const { decision: next, text, parts } = draft;
        if (!next.messageId && !draft.complete) return null;
        if (next.messageId) {
          const [primary] = await tx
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
            .for('update');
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
          const writeAt = clock();
          if (
            windowFor(timeZone, writeAt)?.scope !== scope ||
            draft.schoolExpiresAt.some((expiresAt) => expiresAt <= writeAt) ||
            (draft.holidayItem && draft.holidayItem.leadDay !== ownerLocalDay(timeZone, writeAt)) ||
            draft.birthdays.some(({ source }) => source.due < ownerLocalDay(timeZone, writeAt))
          )
            throw new WeeklyPickupExpired();
          await tx.insert(messages).values({
            id: next.messageId,
            conversationId: destination.id,
            taskId: task.id,
            role: 'assistant',
            origin: 'assistant',
            text,
            parts: [{ type: 'text', text }, ...parts],
            createdAt: at,
          });
          await tx
            .update(conversations)
            .set({ updatedAt: at })
            .where(eq(conversations.id, destination.id));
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
              name: careReceiptName(agentId, key),
              cursor: next.messageId,
              updatedAt: at,
            })),
          );
        }
        const values = { cursor: JSON.stringify(next), updatedAt: at };
        await tx
          .insert(maintenanceCursors)
          .values({ name: cursor, ...values })
          .onConflictDoUpdate({
            target: maintenanceCursors.name,
            set: values,
          });
        return next;
      });
  const decision = await publication.catch((error: unknown) => {
    if (!(error instanceof WeeklyPickupExpired)) throw error;
    rejectedCareWrite = true;
    return null;
  });
  if (decision) return result(decision);
  const retryAt = new Date(clock().getTime() + 15 * 60_000);
  if ((!complete || rejectedCareWrite) && windowFor(timeZone, retryAt)?.scope === scope)
    return { done: false, summary: 'Weekly review waiting for source coverage', runAfter: retryAt };
  return { done: true, summary: 'Weekly review withheld (source or permission unavailable)' };
}
