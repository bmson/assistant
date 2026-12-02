import { createHash, randomUUID } from 'node:crypto';
import {
  type BriefingCalendarReader,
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
  postgresWeeklyCareCurrent,
  schedules,
  type TaskRow,
} from '@assistant/db';
import {
  decodeRecord,
  FirestoreOwnerNoticeRepository,
  firestoreWeeklyCareCurrent,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  isWeeklyReviewSchedule,
  type Records,
  type WeeklyCarePlanFence,
} from '@assistant/persistence';
import { and, eq, isNull } from 'drizzle-orm';
import type { AgentDeps } from './deps.js';

/** C7 supplies assessed intervals and a current, owner-scoped evidence witness. */
export interface WeeklyCareCoverage {
  days: readonly CareCoverageDay[];
  revision: string;
  carePlanFences?: WeeklyCarePlanFence[];
  expiresAt: Date;
  isCurrent(now: Date): Promise<boolean>;
}

type ReadCare = (request: CareWeekRequest) => Promise<WeeklyCareCoverage | null>;
type Finding = { key: string; title: string; detail: string };
type Decision = { week: string; messageId: string | null; delivered: string[] };

function findingKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function readDecision(value: unknown): Decision | null {
  return typeof value === 'string' ? (JSON.parse(value) as Decision) : null;
}

export async function weeklyReviewJob(
  deps: Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>,
  task: TaskRow,
  clock: () => Date,
  calendarReader: BriefingCalendarReader | undefined,
  readCare?: ReadCare,
) {
  const trigger = task.trigger as {
    source?: string;
    payload?: { schedule?: string; scheduleId?: string; occurrenceId?: string };
  };
  const { scheduleId, occurrenceId } = trigger.payload ?? {};
  const inactive = { done: true, summary: 'Weekly review skipped (stale or disabled occurrence)' };
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.conversationId ||
    trigger.source !== 'schedule' ||
    trigger.payload?.schedule !== 'weekly-review' ||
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
  const window = weeklyReviewWindow(timeZone, now);
  if (!window || occurrenceId !== `schedule:${scheduleId}:${window.dueAt.toISOString()}`)
    return inactive;
  const current = (schedule: Records['schedules'] | undefined, zone: unknown, at: Date) =>
    schedule?.id === scheduleId &&
    schedule.agentId === agentId &&
    schedule.enabled &&
    isWeeklyReviewSchedule(schedule) &&
    schedule.lastRunAt !== null &&
    schedule.lastRunAt >= window.dueAt &&
    schedule.nextRunAt !== null &&
    schedule.nextRunAt > window.dueAt &&
    zone === timeZone &&
    weeklyReviewWindow(timeZone, at)?.monday === window.monday;

  const cursor = `weekly-review-v1:${agentId}`;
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
  if (old?.week === window.monday) return result(old);

  const fence = store
    ? await readPrivacyErasureFence(store, agentId)
    : await ownerNoticeObservationFence(deps.db, agentId);
  const [calendar, care] = await Promise.all([
    calendarReader?.({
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
  const careFindings =
    careCurrent && care
      ? care.days.flatMap((day): Finding[] => {
          const label = day.childLabel?.replace(/\s+/g, ' ').trim().slice(0, 80);
          const identify = (title: string) => (label ? `${label} · ${title}` : title);
          const gaps =
            day.coverage === 'uncovered'
              ? day.gaps
                  .filter((gap) => Date.parse(gap.end) > +now)
                  .map((gap) => ({
                    key: findingKey(['care', day.childId, gap.start, gap.end]),
                    title: identify('Care coverage needed'),
                    detail: `${stamp(gap.start)} – ${stamp(gap.end)}. Confirm who can cover this time.`,
                  }))
              : [];
          if (day.school === 'early-dismissal' && day.pickupAt && Date.parse(day.pickupAt) > +now) {
            const detail = day.coverage === 'unverified' ? ' Care after pickup is unverified.' : '';
            gaps.unshift({
              key: findingKey(['early-pickup', day.childId, day.date, day.pickupAt]),
              title: identify('Early pickup'),
              detail: `${stamp(day.pickupAt)}.${detail}`,
            });
          }
          return gaps;
        })
      : [];
  const partialCalendar = Boolean(calendarReader && calendar?.complete !== true);
  const partialCare = Boolean(
    readCare && (!careCurrent || care?.days.some((day) => day.coverage === 'unverified')),
  );
  const complete = !partialCalendar && !partialCare;
  const { monday, lastDay } = window;

  let rejectedCareWrite = false;
  function prepare(previous: Decision | null, at: Date, boundCurrent: boolean) {
    const seen = new Set(previous?.delivered ?? []);
    const expiredCare = Boolean(care && (!boundCurrent || care.expiresAt <= at));
    const fresh = [...calendarFindings, ...(expiredCare ? [] : careFindings)];
    const items = [...new Map(fresh.map((finding) => [finding.key, finding])).values()]
      .filter((finding) => !seen.has(finding.key))
      .slice(0, 7);
    const title = `Weekly review · ${monday} to ${lastDay}`;
    const limitations = [
      partialCalendar ? 'Some calendars could not be checked.' : '',
      partialCare || expiredCare ? 'Some care coverage could not be verified.' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const card = {
      kind: 'briefing',
      id: `${cursor}:${monday}`,
      review: 'weekly',
      date: `${monday} to ${lastDay}`,
      timeZone,
      lead: limitations,
      sections: [
        {
          type: 'attention',
          title: 'Week-ahead logistics',
          items: items.map(({ title, detail }) => ({ title, detail })),
        },
      ],
    };
    return {
      complete: complete && !expiredCare,
      decision: {
        week: monday,
        messageId: items.length ? randomUUID() : null,
        delivered: [...seen, ...items.map(({ key }) => key)].slice(-84),
      },
      text: [title, limitations, ...items.map((item) => `${item.title}. ${item.detail}`)]
        .filter(Boolean)
        .join('\n'),
      card,
    };
  }

  const decision = store
    ? await store.db.runTransaction(async (tx) => {
        const ownerRef = store.doc('agents', agentId);
        const scheduleRef = store.doc('schedules', scheduleId);
        const cursorRef = store.doc('maintenanceCursors', cursor);
        const [ownerRow, scheduleRow, cursorRow, privacy] = await tx.getAll(
          ownerRef,
          scheduleRef,
          cursorRef,
          store.doc('privacyErasureJobs', agentId),
        );
        const at = clock();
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
        if (previous?.week === window.monday) return previous;
        if (previous && previous.week > window.monday) return null;
        const boundCurrent = (
          await Promise.all(
            (care?.carePlanFences ?? []).map((binding) =>
              binding.ownerId === agentId && binding.weekStart === monday
                ? firestoreWeeklyCareCurrent(tx, store, binding, at)
                : false,
            ),
          )
        ).every(Boolean);
        rejectedCareWrite ||= !boundCurrent;
        const draft = prepare(previous, at, boundCurrent);
        const { decision: next, text, card } = draft;
        if (!next.messageId && !draft.complete) return null;
        if (next.messageId) {
          const notices = new FirestoreOwnerNoticeRepository(store, agentId);
          const destination = await notices.prepareNoticeInTransaction(tx, task.id);
          notices.appendNoticeInTransaction(tx, destination, {
            id: next.messageId,
            text,
            taskId: task.id,
            extraParts: [{ type: 'data-card', data: card }],
            now: at,
          });
        }
        tx.set(cursorRef, { name: cursor, cursor: JSON.stringify(next), updatedAt: at });
        return next;
      })
    : await deps.db.transaction(async (tx) => {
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
        const at = clock();
        if (!current(scheduleRow, ownerRow?.timezone, at)) return null;
        const previous = readDecision(cursorRow?.cursor);
        if (previous?.week === window.monday) return previous;
        if (previous && previous.week > window.monday) return null;
        let boundCurrent = true;
        for (const binding of care?.carePlanFences ?? []) {
          if (
            binding.ownerId !== agentId ||
            binding.weekStart !== monday ||
            !(await postgresWeeklyCareCurrent(tx as unknown as Db, binding, at))
          ) {
            boundCurrent = false;
            break;
          }
        }
        rejectedCareWrite ||= !boundCurrent;
        const draft = prepare(previous, at, boundCurrent);
        const { decision: next, text, card } = draft;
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
          await tx.insert(messages).values({
            id: next.messageId,
            conversationId: destination.id,
            taskId: task.id,
            role: 'assistant',
            origin: 'assistant',
            text,
            parts: [
              { type: 'text', text },
              { type: 'data-card', data: card },
            ],
            createdAt: at,
          });
          await tx
            .update(conversations)
            .set({ updatedAt: at })
            .where(eq(conversations.id, destination.id));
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
  if (decision) return result(decision);
  const retryAt = new Date(clock().getTime() + 15 * 60_000);
  if (
    (!complete || rejectedCareWrite) &&
    weeklyReviewWindow(timeZone, retryAt)?.monday === window.monday
  )
    return { done: false, summary: 'Weekly review waiting for source coverage', runAfter: retryAt };
  return { done: true, summary: 'Weekly review withheld (source or permission unavailable)' };
}
