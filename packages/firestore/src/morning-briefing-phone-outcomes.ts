import {
  morningBriefingNotificationKey,
  notificationOutboxDeliveryKey,
  type Records,
  shipmentNoticeKeys,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import {
  exactSettledPushLeg,
  type SettledPushCounts,
  type SettledPushOutcome,
  settledPushLegFields,
  summarizeSettledPushLegs,
} from './settled-push-outcomes.js';
import type { InstallationStore } from './store.js';

export type SavedMorningMessage = Pick<
  Records['messages'],
  'id' | 'conversationId' | 'createdAt' | 'parts'
> & { taskId: string };

function matchesMorningTarget(leg: DocumentSnapshot, owner: string, message: SavedMorningMessage) {
  const data = leg.get('payload.data');
  if (
    leg.get('payload.purpose') !== undefined ||
    data?.route !== 'chat' ||
    data.agentId !== owner ||
    data.conversationId !== message.conversationId ||
    data.taskId !== message.taskId
  )
    return false;
  switch (leg.get('payload.category')) {
    case 'ASSISTANT_UPDATE':
      return (
        data.messageKind === 'briefing' &&
        data.messageId === message.id &&
        data.shipmentMessageId === undefined &&
        data.shipmentCardId === undefined
      );
    case 'ASSISTANT_SHIPMENT':
      return (
        data.messageKind === undefined &&
        data.messageId === undefined &&
        data.shipmentMessageId === message.id &&
        typeof data.shipmentCardId === 'string' &&
        /^delivery-today:gmail:[A-Za-z0-9_-]{1,180}$/u.test(data.shipmentCardId) &&
        shipmentNoticeKeys(message.parts).filter((id) => id === data.shipmentCardId).length === 1
      );
    default:
      return false;
  }
}

async function morningOutcome(
  tx: Transaction,
  store: InstallationStore,
  owner: string,
  message: SavedMorningMessage | null,
  asOf: Date,
): Promise<SettledPushOutcome> {
  if (!message) return 'unknown';
  const key = notificationOutboxDeliveryKey(
    owner,
    morningBriefingNotificationKey(message.taskId, message.id),
  );
  const limit = 20;
  const legs = await tx.get(
    store
      .collection('notificationOutbox')
      .where('deliveryKey', '==', key)
      .select(
        ...settledPushLegFields,
        'payload.purpose',
        'payload.category',
        'payload.data.route',
        'payload.data.agentId',
        'payload.data.conversationId',
        'payload.data.taskId',
        'payload.data.messageId',
        'payload.data.messageKind',
        'payload.data.shipmentMessageId',
        'payload.data.shipmentCardId',
      )
      .limit(limit + 1),
  );
  if (legs.size > limit) return 'unknown';
  return summarizeSettledPushLegs(
    legs.docs.flatMap((leg) =>
      leg.get('adapter') !== 'push'
        ? []
        : [
            matchesMorningTarget(leg, owner, message)
              ? exactSettledPushLeg(leg, key, owner, message.createdAt, asOf)
              : 'unknown',
          ],
    ),
  );
}

/** A duplicate canonical publication is still one saved occurrence, with unknown push outcome. */
export async function readMorningBriefingPhoneOutcomes(
  tx: Transaction,
  store: InstallationStore,
  owner: string,
  messages: Iterable<SavedMorningMessage | null>,
  asOf: Date,
): Promise<SettledPushCounts> {
  const outcomes = await Promise.all(
    Array.from(messages, (message) => morningOutcome(tx, store, owner, message, asOf)),
  );
  const counts = { saved: outcomes.length, acknowledged: 0, skipped: 0, failed: 0, unknown: 0 };
  for (const outcome of outcomes) counts[outcome]++;
  return counts;
}
