import {
  isPingSuppression,
  notificationDeliveryKey,
  notificationOutboxDeliveryKey,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import {
  exactSettledPushLeg,
  type SettledPushOutcome,
  settledPushLegFields,
  summarizeSettledPushLegs,
} from './settled-push-outcomes.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
import {
  fireEffectDocumentId,
  readFirestoreWatchDashboardMessage,
  sourceEventId,
} from './watches.js';

const fireReadLimit = 500;
const watchKinds = ['email', 'web'] as const;
type WatchKind = (typeof watchKinds)[number];
type Fire = Records['watchFires'];
type Suppression = 'quiet-hours' | 'sleep-window' | 'daily-cap';

export type WatchActivityTotals = {
  kind: WatchKind;
  produced: number;
  delivered: number;
  holds: Record<Suppression, number>;
  push: Record<SettledPushOutcome, number>;
};

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 1000;
}

export function exactWatchActivityEffect(
  doc: DocumentSnapshot | undefined,
  fire: Fire,
  kind: 'dashboard_notice' | 'owner_notification' | 'suggestion_enqueue' | 'suggestion_message',
  asOf: Date,
) {
  if (!doc?.exists) return null;
  const row = decodeRecord<Records['watchFireEffects']>(doc.data());
  return row.id === fireEffectDocumentId(fire.id, kind) &&
    doc.id === documentKey(row.id) &&
    row.agentId === fire.agentId &&
    row.fireId === fire.id &&
    row.watchId === fire.watchId &&
    row.kind === kind &&
    row.idempotencyKey === `watch-fire:${fire.watchId}:${fire.triggerRef}:${kind}` &&
    row.updatedAt instanceof Date &&
    row.updatedAt >= fire.createdAt &&
    row.updatedAt < asOf
    ? row
    : null;
}

function latestPolicyReason(effect: Records['watchFireEffects'] | null, text: string) {
  const payload = effect?.payload as { exactDashboard?: unknown; text?: unknown } | undefined;
  const result = effect?.result as { legs?: unknown } | undefined;
  if (
    !effect ||
    !['delivered', 'failed', 'skipped', 'unknown'].includes(effect.status) ||
    payload?.exactDashboard !== true ||
    payload.text !== text ||
    !Array.isArray(result?.legs)
  )
    return null;
  const reasons = new Set<Suppression>();
  for (const leg of result.legs) {
    if (
      (leg?.channel === 'out-of-band' && leg.status === 'held') ||
      (leg?.channel === 'push' && leg.status === 'skipped' && leg.reason === 'sleep-window')
    ) {
      if (isPingSuppression(leg.reason)) reasons.add(leg.reason);
    }
  }
  return reasons.size === 1 ? ([...reasons][0] ?? null) : null;
}

async function findChatReceipt(
  tx: Transaction,
  store: InstallationStore,
  fire: Fire,
  effect: Records['watchFireEffects'] | null,
) {
  if (effect?.status !== 'delivered') return null;
  const payload = effect.payload as {
    conversationId?: unknown;
    channelMessageId?: unknown;
    text?: unknown;
    exactDashboard?: unknown;
  } | null;
  const receipt = effect.result as {
    agentId?: unknown;
    conversationId?: unknown;
    messageId?: unknown;
    channelMessageId?: unknown;
  } | null;
  const channel = `watch-fire:${fire.watchId}:${sourceEventId(fire.triggerRef)}`;
  if (
    payload?.exactDashboard !== true ||
    !validId(payload.conversationId) ||
    !validId(channel) ||
    payload.channelMessageId !== channel ||
    payload.text !== fire.summary ||
    receipt?.channelMessageId !== channel ||
    (receipt.messageId !== undefined &&
      (receipt.agentId !== fire.agentId || receipt.conversationId !== payload.conversationId))
  )
    return null;
  const message = await readFirestoreWatchDashboardMessage(tx, store, {
    agentId: fire.agentId,
    conversationId: payload.conversationId,
    channelMessageId: channel,
    text: fire.summary,
  });
  return message && (receipt.messageId === undefined || receipt.messageId === message.id)
    ? message
    : null;
}

function watchPushTarget(
  fire: Fire,
  effect: Records['watchFireEffects'] | null,
  message: Awaited<ReturnType<typeof findChatReceipt>>,
  asOf: Date,
) {
  const payload = effect?.payload as
    | { exactDashboard?: unknown; text?: unknown; urgency?: unknown }
    | undefined;
  if (
    !effect ||
    !['sending', 'delivered', 'failed', 'skipped', 'unknown'].includes(effect.status) ||
    !Number.isSafeInteger(effect.attempts) ||
    effect.attempts < 1 ||
    !(effect.createdAt instanceof Date) ||
    !(fire.createdAt <= effect.createdAt && effect.createdAt <= effect.updatedAt) ||
    payload?.exactDashboard !== true ||
    payload.urgency !== 'ambient' ||
    payload.text !== fire.summary ||
    !message?.createdAt ||
    !(fire.createdAt <= message.createdAt && message.createdAt < asOf)
  )
    return null;
  return {
    key: notificationOutboxDeliveryKey(
      fire.agentId,
      notificationDeliveryKey('watch-owner-notice', effect.id),
    ),
    conversationId: message.conversationId,
    messageId: message.id,
    savedAt: new Date(Math.max(+message.createdAt, +effect.createdAt)),
  };
}

type WatchPushTarget = NonNullable<ReturnType<typeof watchPushTarget>>;

async function readWatchPushOutcomes(
  tx: Transaction,
  store: InstallationStore,
  owner: string,
  asOf: Date,
  targets: readonly WatchPushTarget[],
) {
  const byKey = new Map(targets.map((target) => [target.key, target]));
  const keys = [...byKey.keys()];
  const results = new Map<string, SettledPushOutcome>();
  const batchSize = 30;
  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const batch = keys.slice(offset, offset + batchSize);
    const limit = 20 * batch.length;
    const legs = await tx.get(
      store
        .collection('notificationOutbox')
        .where('deliveryKey', 'in', batch)
        .select(
          ...settledPushLegFields,
          'payload.category',
          'payload.purpose',
          'payload.data.route',
          'payload.data.agentId',
          'payload.data.conversationId',
          'payload.data.messageKind',
          'payload.data.messageId',
          'payload.data.taskId',
        )
        .limit(limit + 1),
    );
    if (legs.size > limit) continue;
    const resultsByKey = new Map<string, SettledPushOutcome[]>();
    for (const leg of legs.docs) {
      const key = leg.get('deliveryKey');
      const target = byKey.get(key);
      if (!target || leg.get('adapter') !== 'push') continue;
      const data = leg.get('payload.data');
      const matches =
        leg.get('payload.category') === 'ASSISTANT_UPDATE' &&
        leg.get('payload.purpose') === undefined &&
        data?.route === 'chat' &&
        data.agentId === owner &&
        data.conversationId === target.conversationId &&
        data.messageKind === 'topic-watch' &&
        data.messageId === target.messageId &&
        data.taskId === undefined;
      const outcomes = resultsByKey.get(key) ?? [];
      outcomes.push(
        matches ? exactSettledPushLeg(leg, key, owner, target.savedAt, asOf) : 'unknown',
      );
      resultsByKey.set(key, outcomes);
    }
    for (const [key, outcomes] of resultsByKey)
      results.set(key, summarizeSettledPushLegs(outcomes));
  }
  return results;
}

/** Count accepted watch matches by fire time, then verify the latest effects and saved Chat. */
export async function firestoreWatchActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<WatchActivityTotals[]> {
  return store.db.runTransaction(
    async (tx) => {
      const fires = await tx.get(
        store
          .collection('watchFires')
          .where('agentId', '==', agentId)
          .where('createdAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('createdAt', '<', asOf)
          .orderBy('createdAt', 'desc')
          .limit(fireReadLimit + 1),
      );
      if (fires.size > fireReadLimit) throw new Error('Watch fire read exceeded its bound');

      const rows = await Promise.all(
        fires.docs.map(async (doc) => {
          const fire = decodeRecord<Fire>(doc.data());
          if (
            !validId(fire.id) ||
            doc.id !== documentKey(fire.id) ||
            fire.agentId !== agentId ||
            !validId(fire.watchId) ||
            !validId(fire.triggerRef) ||
            !(fire.createdAt instanceof Date) ||
            typeof fire.summary !== 'string' ||
            !fire.summary.trim()
          )
            return null;
          const [watch, dashboard, phone] = await tx.getAll(
            store.doc('watches', fire.watchId),
            store.doc('watchFireEffects', fireEffectDocumentId(fire.id, 'dashboard_notice')),
            store.doc('watchFireEffects', fireEffectDocumentId(fire.id, 'owner_notification')),
          );
          if (watch?.get('id') !== fire.watchId || watch.get('agentId') !== agentId) return null;
          const kind = watch.get('kind');
          if (
            !(
              (kind === 'email' &&
                fire.triggerRef.startsWith('gmail:') &&
                fire.triggerRef.length > 6) ||
              (kind === 'web' && fire.triggerRef.startsWith('web:') && fire.triggerRef.length > 4)
            )
          )
            return null;
          const chat = await findChatReceipt(
            tx,
            store,
            fire,
            exactWatchActivityEffect(dashboard, fire, 'dashboard_notice', asOf),
          );
          const phoneEffect = exactWatchActivityEffect(phone, fire, 'owner_notification', asOf);
          return {
            kind: kind as WatchKind,
            key: JSON.stringify([fire.watchId, fire.triggerRef]),
            delivered: !!chat,
            reason: chat ? latestPolicyReason(phoneEffect, fire.summary) : null,
            push: watchPushTarget(fire, phoneEffect, chat, asOf),
          };
        }),
      );

      const byOccurrence = new Map<string, NonNullable<(typeof rows)[number]>>();
      for (const row of rows) {
        if (!row) continue;
        const prior = byOccurrence.get(row.key);
        if (prior === undefined) byOccurrence.set(row.key, row);
        else byOccurrence.set(row.key, { ...prior, delivered: false, reason: null, push: null });
      }
      const targets = [...byOccurrence.values()].flatMap(({ push }) => (push ? [push] : []));
      const results = targets.length
        ? await assertPrivacyErasureInactiveInTransaction(tx, store, agentId)
            .then(() => readWatchPushOutcomes(tx, store, agentId, asOf, targets))
            .catch(() => new Map<string, SettledPushOutcome>())
        : new Map<string, SettledPushOutcome>();
      return watchKinds.map((kind) => {
        const counts: WatchActivityTotals = {
          kind,
          produced: 0,
          delivered: 0,
          holds: { 'quiet-hours': 0, 'sleep-window': 0, 'daily-cap': 0 },
          push: { acknowledged: 0, skipped: 0, failed: 0, unknown: 0 },
        };
        for (const row of byOccurrence.values()) {
          if (row.kind !== kind) continue;
          counts.produced++;
          if (row.delivered) counts.delivered++;
          if (row.reason) counts.holds[row.reason]++;
          counts.push[(row.push && results.get(row.push.key)) || 'unknown']++;
        }
        return counts;
      });
    },
    { readOnly: true },
  );
}
