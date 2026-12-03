import { enqueueTask, InboundEventSchema } from '@assistant/core';
import type { WatchRow } from '@assistant/db';
import type {
  MessageRepository,
  SavedMessageNotificationTarget,
  TaskRepository,
  WatchFireEffect,
  WatchRepository,
} from '@assistant/persistence';
import { isSavedNotificationMessageId, notificationDeliveryKey } from '@assistant/persistence';
import type { OwnerNotifier } from '../platform.js';

/** Durable watch work is recorded before any destination is touched. */
export interface WatchFireDeps {
  watches: WatchRepository;
  messages: MessageRepository;
  tasks?: TaskRepository;
  notifyOwner: OwnerNotifier['notifyOwner'];
}

const EFFECT_LEASE_MS = 60_000;

export interface WatchFireDeliveryResult {
  recorded: boolean;
  fireId: string | null;
  legs: Array<{ kind: string; status: string }>;
}

function payloadRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readTopicWatchTarget(
  deps: WatchFireDeps,
  dashboard: WatchFireEffect,
): Promise<SavedMessageNotificationTarget | null> {
  const payload = payloadRecord(dashboard.payload);
  if (
    typeof payload.conversationId !== 'string' ||
    !isSavedNotificationMessageId('topic-watch', payload.conversationId) ||
    typeof payload.text !== 'string' ||
    typeof payload.channelMessageId !== 'string' ||
    !payload.channelMessageId.startsWith(`watch-fire:${dashboard.watchId}:`)
  )
    return null;
  const messageId = await deps.watches.readDashboardMessageId({
    agentId: dashboard.agentId,
    conversationId: payload.conversationId,
    channelMessageId: payload.channelMessageId,
    text: payload.text,
  });
  if (!messageId || !isSavedNotificationMessageId('topic-watch', messageId)) return null;
  if (dashboard.status === 'delivered') {
    const receipt = payloadRecord(dashboard.result);
    if (
      receipt.channelMessageId !== payload.channelMessageId ||
      (receipt.messageId !== undefined &&
        (receipt.messageId !== messageId ||
          receipt.agentId !== dashboard.agentId ||
          receipt.conversationId !== payload.conversationId))
    )
      return null;
  }
  return {
    kind: 'topic-watch',
    agentId: dashboard.agentId,
    conversationId: payload.conversationId,
    messageId,
  };
}

async function deliverEffect(
  deps: WatchFireDeps,
  effect: WatchFireEffect,
  savedMessageTarget?: SavedMessageNotificationTarget,
): Promise<'delivered' | 'failed' | 'unknown' | 'skipped' | void> {
  const payload = payloadRecord(effect.payload);
  const now = new Date();
  if (effect.kind === 'dashboard_notice') {
    if (
      typeof payload.conversationId !== 'string' ||
      typeof payload.text !== 'string' ||
      typeof payload.channelMessageId !== 'string'
    )
      throw new Error('watch notice effect is malformed');
    await deps.messages.append({
      conversationId: payload.conversationId,
      role: 'assistant',
      origin: 'assistant',
      parts: [{ type: 'text', text: payload.text }],
      text: payload.text,
      channelMessageId: payload.channelMessageId,
    });
    const target =
      payload.exactDashboard === true ? await readTopicWatchTarget(deps, effect) : null;
    const status = payload.exactDashboard === true && !target ? 'skipped' : 'delivered';
    await deps.watches.finishFireEffect({
      agentId: effect.agentId,
      effectId: effect.id,
      status,
      result: {
        channelMessageId: payload.channelMessageId,
        ...(target
          ? {
              agentId: target.agentId,
              conversationId: target.conversationId,
              messageId: target.messageId,
            }
          : {}),
      },
      now,
    });
    return status;
  }

  if (effect.kind === 'suggestion_enqueue') {
    if (
      typeof payload.watchId !== 'string' ||
      typeof payload.triggerRef !== 'string' ||
      typeof payload.externalEventId !== 'string'
    )
      throw new Error('watch suggest enqueue effect is malformed');
    if (!deps.tasks) throw new Error('watch suggest task repository is unavailable');
    const event = InboundEventSchema.parse({
      source: 'internal',
      externalEventId: payload.externalEventId,
      agentId: effect.agentId,
      trust: 'assistant',
      payload: { job: 'watch.suggest', watchId: payload.watchId, triggerRef: payload.triggerRef },
    });
    await enqueueTask(deps.tasks, { event, type: 'adhoc', budgetUsdLimit: '0.06', maxSteps: 2 });
    await deps.watches.finishFireEffect({
      agentId: effect.agentId,
      effectId: effect.id,
      status: 'delivered',
      result: { externalEventId: payload.externalEventId },
      now,
    });
    return 'delivered';
  }

  if (effect.kind === 'suggestion_message') {
    if (typeof payload.watchId !== 'string' || typeof payload.triggerRef !== 'string')
      throw new Error('watch suggestion message effect is malformed');
    const prepared = await deps.watches.getPreparedSuggestion({
      agentId: effect.agentId,
      watchId: payload.watchId,
      triggerRef: payload.triggerRef,
    });
    if (!prepared || prepared.suggestion.status !== 'pending') {
      await deps.watches.finishFireEffect({
        agentId: effect.agentId,
        effectId: effect.id,
        status: 'skipped',
        result: { reason: 'suggestion is no longer pending' },
        now,
      });
      return 'skipped';
    }
    const currentPayload = payloadRecord(prepared.effect.payload);
    if (
      typeof currentPayload.conversationId !== 'string' ||
      typeof currentPayload.text !== 'string' ||
      typeof currentPayload.channelMessageId !== 'string'
    )
      throw new Error('watch suggestion message payload is malformed');
    await deps.messages.append({
      conversationId: currentPayload.conversationId,
      role: 'assistant',
      origin: 'assistant',
      parts: [
        { type: 'text', text: currentPayload.text },
        {
          type: 'suggestion',
          suggestionId: prepared.suggestion.id,
          summary: prepared.suggestion.summary,
          proposedAction: prepared.suggestion.proposedAction,
        },
      ],
      text: currentPayload.text,
      channelMessageId: currentPayload.channelMessageId,
    });
    await deps.watches.finishFireEffect({
      agentId: effect.agentId,
      effectId: effect.id,
      status: 'delivered',
      result: { channelMessageId: currentPayload.channelMessageId },
      now,
    });
    return 'delivered';
  }

  if (effect.kind === 'owner_notification') {
    if (typeof payload.text !== 'string') throw new Error('watch notification effect is malformed');
    let delivery: Awaited<ReturnType<typeof deps.notifyOwner>>;
    try {
      delivery = await deps.notifyOwner({
        deliveryKey: notificationDeliveryKey('watch-owner-notice', effect.id),
        text: payload.text,
        urgency: payload.urgency === 'ambient' ? 'ambient' : undefined,
        ...(savedMessageTarget ? { savedMessageTarget } : {}),
      });
    } catch (error) {
      // The provider may have accepted before a timeout. Never turn an
      // ambiguous send into an automatic duplicate.
      await deps.watches.finishFireEffect({
        agentId: effect.agentId,
        effectId: effect.id,
        status: 'unknown',
        result: { reason: 'notification outcome is unknown' },
        now: new Date(),
      });
      console.error('watch owner notification outcome unknown', error);
      throw error;
    }
    const legs = delivery && 'legs' in delivery ? delivery.legs : [];
    const status = !delivery
      ? 'unknown'
      : legs.some((leg) => leg.status === 'unknown')
        ? 'unknown'
        : legs.some((leg) => leg.status === 'delivered')
          ? 'delivered'
          : legs.some((leg) => leg.status === 'failed')
            ? 'failed'
            : legs.some((leg) => leg.status === 'held')
              ? 'failed'
              : 'skipped';
    await deps.watches.finishFireEffect({
      agentId: effect.agentId,
      effectId: effect.id,
      status,
      result: { legs },
      now: new Date(),
    });
    return status;
  }
}

/** Replay each fire's independent effects; each leg has its own persisted state. */
export async function drainWatchFireEffects(
  deps: WatchFireDeps,
  agentId: string,
  fireId?: string,
  now = new Date(),
): Promise<{ delivered: number; unknown: number; failed: number }> {
  await deps.watches.recoverExpiredFireEffectClaims(agentId, now);
  const effects = fireId
    ? await deps.watches.fireEffectsForFire(agentId, fireId)
    : await deps.watches.pendingFireEffects(agentId, 100);
  const result = { delivered: 0, unknown: 0, failed: 0 };
  const attempted = new Set<string>();
  const processEffect = async (effect: WatchFireEffect): Promise<void> => {
    if (attempted.has(effect.id) || (effect.status !== 'pending' && effect.status !== 'failed'))
      return;
    attempted.add(effect.id);

    const exactTopic =
      effect.kind === 'owner_notification' && payloadRecord(effect.payload).exactDashboard === true;
    let savedMessageTarget: SavedMessageNotificationTarget | null = null;
    if (exactTopic) {
      try {
        const readDashboard = async () =>
          (await deps.watches.fireEffectsForFire(agentId, effect.fireId)).find(
            (candidate) =>
              candidate.kind === 'dashboard_notice' && candidate.watchId === effect.watchId,
          );
        let dashboard = await readDashboard();
        if (dashboard && (dashboard.status === 'pending' || dashboard.status === 'failed')) {
          // The bounded pending batch can contain the phone leg without its dashboard leg.
          await processEffect(dashboard);
          dashboard = await readDashboard();
        }
        if (dashboard && ['pending', 'sending', 'failed'].includes(dashboard.status)) return;
        if (
          dashboard?.status === 'delivered' &&
          payloadRecord(dashboard.payload).text === payloadRecord(effect.payload).text
        ) {
          savedMessageTarget = await readTopicWatchTarget(deps, dashboard);
        }
      } catch (error) {
        // No provider call can be uncertain while the phone effect is unclaimed.
        console.error('Unable to recover the topic watch dashboard message', error);
        result.failed += 1;
        return;
      }
    }

    if (exactTopic && !savedMessageTarget) {
      await deps.watches.skipUnavailableTopicWatchNotification({
        agentId,
        effectId: effect.id,
        now,
      });
      return;
    }
    const claimed = await deps.watches.claimFireEffect({
      agentId,
      effectId: effect.id,
      now,
      leaseMs: EFFECT_LEASE_MS,
    });
    if (!claimed) return;
    try {
      const status = await deliverEffect(deps, effect, savedMessageTarget ?? undefined);
      if (status === 'unknown') result.unknown += 1;
      else if (status === 'failed') result.failed += 1;
      else if (!exactTopic || status === 'delivered') result.delivered += 1;
    } catch (error) {
      if (effect.kind === 'owner_notification') {
        // The request threw before a typed receipt was available.
        result.unknown += 1;
      } else {
        await deps.watches.finishFireEffect({
          agentId,
          effectId: effect.id,
          status: 'failed',
          result: {
            reason: error instanceof Error ? error.message.slice(0, 300) : 'delivery failed',
          },
          now: new Date(),
        });
        result.failed += 1;
      }
    }
  };
  for (const effect of effects) await processEffect(effect);
  return result;
}

/** Record one watch firing; durable effects are drained independently. */
export async function recordWatchFire(
  deps: WatchFireDeps,
  watch: WatchRow,
  fire: {
    triggerRef: string;
    text: string;
    channelMessageId: string;
    excerpt?: string;
    state?: unknown;
    expectedNextPollAt?: Date;
  },
  now: Date,
): Promise<WatchFireDeliveryResult> {
  const result = await deps.watches.recordFire({
    watchId: watch.id,
    agentId: watch.agentId,
    triggerRef: fire.triggerRef,
    summary: fire.text,
    excerpt: fire.excerpt ?? '',
    now,
    ...(fire.state !== undefined ? { state: fire.state } : {}),
    ...(fire.expectedNextPollAt ? { expectedNextPollAt: fire.expectedNextPollAt } : {}),
  });
  if (result.fireId) await drainWatchFireEffects(deps, watch.agentId, result.fireId, now);
  const effects = result.fireId
    ? await deps.watches.fireEffectsForFire(watch.agentId, result.fireId)
    : [];
  return {
    recorded: result.recorded,
    fireId: result.fireId ?? null,
    legs: effects.map((effect) => ({ kind: effect.kind, status: effect.status })),
  };
}
