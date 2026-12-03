import {
  currentDeliveryNotice,
  type DeliveryNoticeTarget,
  decideSavedDeliveryNotice,
  deliveryNoticeSignalIds,
  parseSignal,
  savedDeliveryNotice,
} from '@assistant/persistence';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  agents,
  conversations,
  emailIngest,
  emailObserverSources,
  messages,
  proactiveMoments,
  signals,
  tasks,
} from './schema.js';

export function postgresDeliveryNotice(
  db: Db,
  target: DeliveryNoticeTarget,
  clock = () => new Date(),
) {
  if (target.messageId.startsWith('briefing:')) return Promise.resolve(null);
  return db.transaction(async (tx) => {
    await lockPostgresPrivacyObservationFence(tx, target.agentId);
    const [stored] = await tx
      .select({ message: messages, task: tasks, timeZone: agents.timezone })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .innerJoin(tasks, eq(messages.taskId, tasks.id))
      .innerJoin(agents, eq(conversations.agentId, agents.id))
      .where(
        and(
          eq(messages.id, target.messageId),
          eq(conversations.id, target.conversationId),
          eq(conversations.agentId, target.agentId),
          eq(conversations.channel, 'chat'),
        ),
      )
      .for('update', { of: messages });
    if (!stored) return null;
    const notice = savedDeliveryNotice(stored.message, stored.task, target);
    if (!notice) return null;

    const [moment] = await tx
      .select()
      .from(proactiveMoments)
      .where(
        and(
          eq(proactiveMoments.agentId, target.agentId),
          eq(proactiveMoments.momentKey, notice.momentKey),
        ),
      );
    const [ingest] = await tx
      .select()
      .from(emailIngest)
      .where(
        and(
          eq(emailIngest.agentId, target.agentId),
          eq(emailIngest.channelMessageId, notice.channelMessageId),
        ),
      )
      .for('share');
    if (!moment || !ingest?.admittedSourceId) return null;
    const [source] =
      ingest.admittedSourceKind === 'message'
        ? await tx
            .select({ text: messages.text })
            .from(messages)
            .innerJoin(conversations, eq(messages.conversationId, conversations.id))
            .where(
              and(
                eq(messages.id, ingest.admittedSourceId),
                eq(messages.channelMessageId, ingest.channelMessageId),
                eq(conversations.agentId, target.agentId),
              ),
            )
            .for('share')
        : await tx
            .select({ text: emailObserverSources.body })
            .from(emailObserverSources)
            .where(
              and(
                eq(emailObserverSources.id, ingest.admittedSourceId),
                eq(emailObserverSources.agentId, target.agentId),
                eq(emailObserverSources.channelMessageId, ingest.channelMessageId),
              ),
            )
            .for('share');
    if (!source) return null;
    const ids = deliveryNoticeSignalIds(ingest, source.text);
    if (!ids.length) return null;
    const candidates = await tx
      .select({ record: signals.record })
      .from(signals)
      .where(and(eq(signals.agentId, target.agentId), inArray(signals.id, ids)))
      .for('share');
    const now = clock();
    if (
      !currentDeliveryNotice(
        notice,
        target,
        ingest,
        source.text,
        candidates.map(({ record }) => parseSignal(record)),
        moment,
        now,
        stored.timeZone,
      )
    )
      return null;
    const result = decideSavedDeliveryNotice(notice, target.choice, now, stored.timeZone);
    if (result.parts)
      await tx
        .update(messages)
        .set({ parts: result.parts })
        .where(eq(messages.id, target.messageId));
    return result.state;
  });
}
