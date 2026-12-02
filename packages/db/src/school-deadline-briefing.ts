import {
  collectSchoolDeadlineEvidence,
  deliveryDayKey,
  finishSchoolDeadlineLookup,
  hasSchoolFormDeadline,
  parseSignal,
  SCHOOL_DEADLINE_DAY_LIMIT,
  SCHOOL_DEADLINE_MAIL_LIMIT,
  SCHOOL_DEADLINE_THREAD_LIMIT,
  type SchoolDeadlineSignal,
} from '@assistant/persistence';
import { and, eq, gte, inArray, type SQL, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { conversations, emailIngest, messages, signals } from './schema.js';

export async function readPostgresSchoolDeadlines(
  db: Db,
  owner: string,
  cutoffDate: string,
  now: Date,
  recentSince?: Date,
) {
  const empty = () => collectSchoolDeadlineEvidence([], owner);
  const projection = await db
    .select({ record: signals.record })
    .from(signals)
    .where(
      and(
        eq(signals.agentId, owner),
        inArray(signals.kind, ['school-form-deadline', 'legacy-school-form-deadline']),
        eq(signals.at, deliveryDayKey(cutoffDate)),
      ),
    )
    .limit(2 * SCHOOL_DEADLINE_DAY_LIMIT + 1)
    .for('share');
  if (projection.length > 2 * SCHOOL_DEADLINE_DAY_LIMIT) return empty();
  const markers = projection.flatMap(({ record }) => {
    const signal = parseSignal(record);
    return (signal.kind === 'school-form-deadline' ||
      signal.kind === 'legacy-school-form-deadline') &&
      signal.agentId === owner &&
      signal.cutoffDate === cutoffDate &&
      signal.validFrom <= now.toISOString()
      ? [signal]
      : [];
  });
  if (new Set(markers.map(({ ingestId }) => ingestId)).size > SCHOOL_DEADLINE_DAY_LIMIT)
    return empty();
  const admitted = new Map(
    markers.flatMap((signal) =>
      signal.kind === 'school-form-deadline' ? [[signal.ingestId, signal] as const] : [],
    ),
  );
  const readMail = (predicate: SQL | undefined) =>
    db
      .select()
      .from(emailIngest)
      .where(and(eq(emailIngest.agentId, owner), predicate));
  const [indexed, recent] = await Promise.all([
    markers.length
      ? readMail(
          inArray(
            emailIngest.id,
            markers.map((s) => s.ingestId),
          ),
        ).for('share')
      : [],
    recentSince
      ? readMail(
          and(
            gte(emailIngest.createdAt, recentSince),
            sql`${emailIngest.dates} @> '[{"kind":"school-notice","noticeType":"form-deadline"}]'::jsonb`,
          ),
        )
          .limit(SCHOOL_DEADLINE_MAIL_LIMIT + 1)
          .for('share')
      : [],
  ]);
  if (recent.length > SCHOOL_DEADLINE_MAIL_LIMIT) return empty();
  const roots = [
    ...recent,
    ...indexed.filter((row) =>
      markers.some(
        (s) =>
          s.ingestId === row.id &&
          s.sourceRefs[0].id === row.admittedSourceId &&
          Array.isArray(row.dates) &&
          row.dates.some((date) => hasSchoolFormDeadline([date]) && date.iso === cutoffDate),
      ),
    ),
  ];
  return readPostgresSchoolDeadlineEvidence(db, owner, roots, now, admitted);
}

export async function readPostgresSchoolDeadlineEvidence(
  db: Db,
  owner: string,
  roots: readonly (typeof emailIngest.$inferSelect)[],
  now: Date,
  admitted?: ReadonlyMap<string, SchoolDeadlineSignal>,
) {
  const keys = [
    ...new Set(roots.flatMap((row) => (row.providerThreadId ? [row.providerThreadId] : []))),
  ];
  if (keys.length > SCHOOL_DEADLINE_DAY_LIMIT) return collectSchoolDeadlineEvidence([], owner);
  const threads = new Map(
    await Promise.all(
      keys.map(async (key) => {
        const rows = await db
          .select()
          .from(emailIngest)
          .where(and(eq(emailIngest.agentId, owner), eq(emailIngest.providerThreadId, key)))
          .limit(SCHOOL_DEADLINE_THREAD_LIMIT + 1)
          .for('share');
        return [key, rows.length > SCHOOL_DEADLINE_THREAD_LIMIT ? null : rows] as const;
      }),
    ),
  );
  const typed = [
    ...new Map(
      [
        ...roots,
        ...[...threads.values()].flatMap(
          (rows) => rows?.filter((row) => hasSchoolFormDeadline(row.dates)) ?? [],
        ),
      ].map((row) => [row.id, row]),
    ).values(),
  ];
  const sources = await Promise.all(
    typed.map(async (row) => {
      const [message] = row.admittedSourceId
        ? await db
            .select({
              id: messages.id,
              conversationId: messages.conversationId,
              channelMessageId: messages.channelMessageId,
              text: messages.text,
              role: messages.role,
              origin: messages.origin,
              hiddenAt: messages.hiddenAt,
            })
            .from(messages)
            .innerJoin(conversations, eq(conversations.id, messages.conversationId))
            .where(and(eq(messages.id, row.admittedSourceId), eq(conversations.agentId, owner)))
            .for('share')
        : [];
      return { row, message };
    }),
  );
  return finishSchoolDeadlineLookup(
    collectSchoolDeadlineEvidence(sources, owner, admitted),
    threads,
    now,
  );
}
