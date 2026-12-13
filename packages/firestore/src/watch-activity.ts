import { isPingSuppression, pulseDeliveryWindowStart, type Records } from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
import {
  fireEffectDocumentId,
  readFirestoreWatchDashboardMessageId,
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
  if (effect?.status !== 'delivered') return false;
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
    return false;
  const messageId = await readFirestoreWatchDashboardMessageId(tx, store, {
    agentId: fire.agentId,
    conversationId: payload.conversationId,
    channelMessageId: channel,
    text: fire.summary,
  });
  return !!messageId && (receipt.messageId === undefined || receipt.messageId === messageId);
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
          const delivered = await findChatReceipt(
            tx,
            store,
            fire,
            exactWatchActivityEffect(dashboard, fire, 'dashboard_notice', asOf),
          );
          return {
            kind: kind as WatchKind,
            key: JSON.stringify([fire.watchId, fire.triggerRef]),
            delivered,
            reason: delivered
              ? latestPolicyReason(
                  exactWatchActivityEffect(phone, fire, 'owner_notification', asOf),
                  fire.summary,
                )
              : null,
          };
        }),
      );

      const byOccurrence = new Map<string, NonNullable<(typeof rows)[number]>>();
      for (const row of rows) {
        if (!row) continue;
        const prior = byOccurrence.get(row.key);
        if (prior === undefined) byOccurrence.set(row.key, row);
        else byOccurrence.set(row.key, { ...prior, delivered: false, reason: null });
      }
      return watchKinds.map((kind) => {
        const counts: WatchActivityTotals = {
          kind,
          produced: 0,
          delivered: 0,
          holds: { 'quiet-hours': 0, 'sleep-window': 0, 'daily-cap': 0 },
        };
        for (const row of byOccurrence.values()) {
          if (row.kind !== kind) continue;
          counts.produced++;
          if (row.delivered) counts.delivered++;
          if (row.reason) counts.holds[row.reason]++;
        }
        return counts;
      });
    },
    { readOnly: true },
  );
}
