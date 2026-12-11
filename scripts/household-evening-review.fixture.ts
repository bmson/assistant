import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
  type InstallationStore,
} from '@assistant/firestore';
import {
  EVENING_LOOK_AHEAD_LABEL,
  type HouseholdCalendarConsumerLink,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../packages/core/src/chat.js';
import { runEveningLookAhead } from '../packages/core/src/proactive/evening-look-ahead.js';
import { runScheduleBatch, upsertSchedule } from '../packages/core/src/workflow/schedules.js';

/** One normal evening occurrence with an independently eligible owner conflict. Reopen the saved link by message ID. */
export async function savedEveningCoverageReview(
  ownerId: string,
  backend: { db: Db } | { store: InstallationStore },
  link: HouseholdCalendarConsumerLink,
  privateValues: readonly string[],
) {
  const pg = await import('@assistant/db');
  const now = new Date('2026-11-26T03:30:00Z');
  const store = 'store' in backend ? backend.store : undefined;
  const db = 'db' in backend ? backend.db : undefined;
  const persistence =
    'db' in backend
      ? pg.createPostgresExecutionPersistence(backend.db)
      : createFirestoreExecutionPersistence(backend.store, ownerId, {
          provider: 'openai',
          model: 'synthetic',
          dimensions: 1536,
          revision: '1',
        });
  const schedules =
    'db' in backend
      ? pg.createPostgresScheduleRepository(backend.db)
      : new FirestoreScheduleRepository(backend.store);
  const notices = store ? persistence.ownerNotices : undefined;
  const writer = notices ?? db;
  if (!writer) throw new Error('Missing fixture notice store');
  const fence =
    notices?.observationFence?.bind(notices) ??
    ((id: string) => {
      if (!db) throw new Error('Missing erasure fence');
      return pg.postgresPrivacyObservationFence(db, id);
    });
  const events = ['Community class', 'Library appointment'].map((summary, index) => ({
    calendarId: 'owner-commitments',
    eventId: `confirmed-${index}`,
    calendar: 'Commitments',
    summary,
    start: '2026-11-26T15:00:00Z',
    end: `2026-11-26T15:${index ? '45' : '30'}:00Z`,
    status: 'confirmed',
    blocksTime: true,
    allDay: false,
    ownerParticipation: {
      status: 'accepted' as const,
      identityVerified: true as const,
      basis: 'attendee-email' as const,
    },
  }));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const before = new Date(+now - 60_000);
    vi.setSystemTime(before);
    const installed = await upsertSchedule(schedules, {
      ...TOMORROW_CHECK_SCHEDULE,
      agentId: ownerId,
      timezone: 'America/Los_Angeles',
      enabled: true,
      nextRunAt: now,
    });
    await schedules.setOwnerEnabled(ownerId, installed.id, true);
    // The PostgreSQL seed already installed the default schedule on its real clock.
    if (db)
      await db
        .update(pg.schedules)
        .set({ nextRunAt: null })
        .where(eq(pg.schedules.id, installed.id));
    await runScheduleBatch(schedules, 'America/Los_Angeles', { now: before });
    vi.setSystemTime(now);
    const due = await runScheduleBatch(schedules, 'America/Los_Angeles', { now });
    const job = due.find(({ schedule }) => schedule === TOMORROW_CHECK_SCHEDULE.name);
    const task = job && (await persistence.tasks.getTask(job.taskId));
    if (!task) throw new Error('No ordinary evening task was scheduled');
    let messageId = '';
    const execute = (eligible: boolean) =>
      runEveningLookAhead(
        {
          executionContext: persistence.executionContext,
          ownerContext: persistence.ownerContext,
          composed: {
            readSchedule: schedules.getByName.bind(schedules),
            prepareWeather: async () => null,
            readCalendar: async () => ({ complete: true, events: eligible ? events : [] }),
            householdCalendarLink: link,
          },
          observationFence: fence,
          publish: async (input) => {
            const saved = await postOwnerNoticeWithDecisionFence(writer, input);
            if (saved.status === 'posted' && saved.messageId) messageId = saved.messageId;
            return saved;
          },
        },
        task,
      );
    expect(await execute(false)).toContain('no verified findings');
    expect(messageId).toBe('');
    expect(await execute(true)).toBe('evening: saved');
    const original = messageId;
    expect(await execute(true)).toBe('evening: already saved');
    expect(messageId).toBe(original);
    const saved =
      'db' in backend
        ? (
            await backend.db
              .select({ parts: pg.messages.parts, text: pg.messages.text })
              .from(pg.messages)
              .where(eq(pg.messages.id, original))
          )[0]
        : (await backend.store.doc('messages', original).get()).data();
    const parts = saved?.parts as
      | Array<{ data?: { id?: string; householdCalendarLink?: string } }>
      | undefined;
    expect(parts?.some((p) => p.data?.id?.startsWith('evening-calendar-conflict:'))).toBe(true);
    expect(saved?.text).toBe(EVENING_LOOK_AHEAD_LABEL);
    const card = parts?.find((p) => p.data?.id?.startsWith('evening-household-review:'))?.data;
    const reference = card?.householdCalendarLink;
    if (!reference) throw new Error('Missing saved household review');
    expect(card).toEqual({
      kind: 'briefing',
      id: 'evening-household-review:2026-11-26',
      date: '2026-11-26',
      timeZone: 'America/Los_Angeles',
      lead: 'Check tomorrow’s Work and shared calendar busy times to plan household coverage.',
      sections: [],
      householdCalendarLink: reference,
    });
    for (const privateValue of privateValues)
      expect(JSON.stringify(saved)).not.toContain(privateValue);
    const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
    if (out)
      writeFileSync(
        join(out, `${persistence.driver}-evening-coverage.json`),
        JSON.stringify(
          {
            driver: persistence.driver,
            taskId: task.id,
            messageId: original,
            observedAt: now.toISOString(),
            cards: parts?.map((p) => p.data?.id),
            repeatedMessageId: messageId,
            referenceHash: createHash('sha256').update(reference).digest('hex'),
          },
          null,
          2,
        ),
        { flag: 'wx' },
      );
    return reference;
  } finally {
    vi.useRealTimers();
  }
}
