import {
  briefingMessageKey,
  DAILY_BRIEFING,
  type NewsBriefingFence,
  type NewsBriefingRequest,
  newsClaimDate,
  newsFeedbackRules,
  newsOccurrenceDate,
  newsSourceAuthorityHash,
  previousNewsOccurrences,
  savedBriefingMatches,
  savedNewsStories,
} from '@assistant/persistence';
import { and, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  agents,
  conversations,
  messages,
  newsFeedback,
  newsProfiles,
  schedules,
  tasks,
} from './schema.js';

export async function postgresNewsClock(db: Pick<Db, 'execute'>): Promise<Date> {
  const [clock] = await db.execute<{ ms: string }>(
    sql`select extract(epoch from clock_timestamp()) * 1000 as ms`,
  );
  return new Date(Number(clock?.ms));
}

export async function readPostgresNewsClaim(
  db: Pick<Db, 'select' | 'execute'>,
  request: NewsBriefingRequest,
  lock = false,
) {
  const ownersQuery = db.select({ id: agents.id, timezone: agents.timezone }).from(agents).limit(2);
  const owners = await (lock ? ownersQuery.for('share') : ownersQuery);
  const owner = owners[0];
  if (owners.length !== 1 || !owner || owner.id !== request.agentId) return null;
  const scheduleQuery = db
    .select()
    .from(schedules)
    .where(and(eq(schedules.agentId, owner.id), eq(schedules.name, DAILY_BRIEFING)));
  const [schedule] = await (lock ? scheduleQuery.for('share') : scheduleQuery);
  const taskQuery = db.select().from(tasks).where(eq(tasks.id, request.taskId));
  const [task] = await (lock ? taskQuery.for('share') : taskQuery);
  const profileQuery = db.select().from(newsProfiles).where(eq(newsProfiles.agentId, owner.id));
  const [profile] = await (lock ? profileQuery.for('share') : profileQuery);
  const date = newsClaimDate({
    request,
    task,
    schedule,
    owner,
    now: new Date(),
    leaseNow: await postgresNewsClock(db),
  });
  if (!date || !schedule || !task?.lockedUntil || !profile || profile.revision !== request.revision)
    return null;
  const [feedback] = await db
    .select({ rules: newsFeedback.rules })
    .from(newsFeedback)
    .where(eq(newsFeedback.agentId, owner.id));
  const authorityHash = newsSourceAuthorityHash({
    ...profile,
    feedback: newsFeedbackRules.parse(feedback?.rules ?? []),
  });
  if (!authorityHash) return null;
  const fence: NewsBriefingFence = { ...request, authorityHash, passkey: null };
  return { fence, date, owner, scheduleId: schedule.id, lockedUntil: task.lockedUntil };
}

export async function previousPostgresNews(
  db: Db,
  scope: { date: string; scheduleId: string; owner: { id: string; timezone: string } },
) {
  const { owner, scheduleId, date } = scope;
  const previous = previousNewsOccurrences(scheduleId, date);
  const candidates = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.agentId, owner.id),
        or(
          and(gte(tasks.externalEventId, previous.from), lt(tasks.externalEventId, previous.until)),
          inArray(tasks.externalEventId, previous.wake),
        ),
      ),
    )
    .limit(9);
  if (candidates.length > 8) throw new Error('Too many daily briefing occurrences');
  const stories = await Promise.all(
    candidates
      .filter((task) => previous.dates.has(newsOccurrenceDate(task, scheduleId, owner.timezone)))
      .map(async (task) => {
        const [row] = await db
          .select({ message: messages })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(
            and(
              eq(conversations.agentId, owner.id),
              eq(messages.channelMessageId, briefingMessageKey(task.id)),
            ),
          )
          .limit(1);
        return savedBriefingMatches(row?.message, task.id)
          ? savedNewsStories(row?.message.parts)
          : [];
      }),
  );
  return stories.flat();
}
