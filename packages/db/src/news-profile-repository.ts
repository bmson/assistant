import {
  briefingMessageKey,
  canonicalNewsStory,
  type NewsProfileRepository,
  type NewsStoryTarget,
  newsFeedbackRules,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { conversations, messages, newsFeedback, newsProfiles } from './schema.js';

async function readStory(
  db: Pick<Db, 'select'>,
  agentId: string,
  target: NewsStoryTarget,
  lock = false,
) {
  const query = db
    .select({ message: messages })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(
      and(
        eq(conversations.agentId, agentId),
        eq(conversations.id, target.conversationId),
        eq(messages.id, target.messageId),
      ),
    )
    .limit(1);
  const [row] = await (lock ? query.for('share') : query);
  const message = row?.message;
  return message?.taskId && message.channelMessageId === briefingMessageKey(message.taskId)
    ? canonicalNewsStory(message, target.index)
    : null;
}

export function createPostgresNewsProfileRepository(db: Db): NewsProfileRepository {
  return {
    async read(agentId) {
      const [row] = await db
        .select({ profile: newsProfiles, feedback: newsFeedback.rules })
        .from(newsProfiles)
        .leftJoin(newsFeedback, eq(newsProfiles.agentId, newsFeedback.agentId))
        .where(eq(newsProfiles.agentId, agentId));
      return row ? { ...row.profile, feedback: newsFeedbackRules.parse(row.feedback ?? []) } : null;
    },
    readStory: (agentId, target) =>
      target.messageId.startsWith('briefing:')
        ? Promise.resolve(null)
        : readStory(db, agentId, target),
    save(profile, expectedRevision, feedback) {
      return db.transaction(async (tx) => {
        const { agentId, ...fields } = profile;
        await lockPostgresPrivacyObservationFence(tx, agentId);
        if (feedback?.witness) {
          const { target, story } = feedback.witness;
          if (
            target.messageId.startsWith('briefing:') ||
            JSON.stringify(await readStory(tx, agentId, target, true)) !== JSON.stringify(story)
          )
            return false;
        }
        const rows =
          expectedRevision === null
            ? await tx.insert(newsProfiles).values(profile).onConflictDoNothing().returning()
            : await tx
                .update(newsProfiles)
                .set(fields)
                .where(
                  and(
                    eq(newsProfiles.agentId, agentId),
                    eq(newsProfiles.revision, expectedRevision),
                  ),
                )
                .returning();
        if (rows.length !== 1) return false;
        if (feedback)
          await tx
            .insert(newsFeedback)
            .values({ agentId, rules: feedback.rules })
            .onConflictDoUpdate({ target: newsFeedback.agentId, set: { rules: feedback.rules } });
        return true;
      });
    },
  };
}
