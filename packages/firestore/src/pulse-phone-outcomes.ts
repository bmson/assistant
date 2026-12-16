import {
  commitmentDueMomentKey,
  isPulseReviewNotificationCard,
  notificationDeliveryKey,
  notificationOutboxDeliveryKey,
  type PulseRatingKind,
  type Records,
  savedLeaveTripPhoneDeliveryKey,
  WATCHDOG_OUTAGE_PUSH_BODY,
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

type PhoneKind = PulseRatingKind | 'watchdog-outage';

export type PulsePhoneOutcomeCounts = {
  kind: PhoneKind;
} & SettledPushCounts;

type Target = {
  kind: PhoneKind;
  momentKey: string;
  message: Records['messages'];
} & (
  | { mode: 'watchdog' | 'mail' | 'commitment' | 'review' }
  | { mode: 'leave-by'; deliveryKey: string | null }
);

export function pulsePhoneTarget(
  moment: { momentKey: string; kind: PhoneKind },
  message: Records['messages'],
): Target | null {
  const { momentKey, kind } = moment;
  if (kind === 'watchdog-outage') return { mode: 'watchdog', kind, momentKey, message };
  if (kind === 'mail-action') return { mode: 'mail', kind, momentKey, message };
  if (kind === 'commitment-due') return { mode: 'commitment', kind, momentKey, message };
  if (kind === 'leave-by') {
    return message.taskId == null
      ? {
          mode: 'leave-by',
          kind,
          momentKey,
          message,
          deliveryKey: savedLeaveTripPhoneDeliveryKey(message.parts),
        }
      : null;
  }
  if (!Array.isArray(message.parts)) return null;
  const cards = message.parts.filter(
    (part) => part?.type === 'data-card' && part.data?.id === momentKey,
  );
  if (kind === 'sweep-recovery' && (cards.length !== 1 || message.taskId != null)) return null;
  const [card] = cards;
  return card && isPulseReviewNotificationCard(card.data)
    ? { mode: 'review', kind, momentKey, message }
    : null;
}

function matchesTarget(leg: DocumentSnapshot, target: Target, owner: string): boolean {
  const { message, mode, momentKey } = target;
  const data = leg.get('payload.data');
  if (mode === 'watchdog') {
    // The incident key binds this generic Chat alert. There is no Review action.
    return (
      data?.route === 'chat' &&
      data.agentId === owner &&
      Object.keys(data).length === 2 &&
      leg.get('payload.purpose') === 'watchdog-outage' &&
      leg.get('payload.category') === 'ASSISTANT_UPDATE' &&
      leg.get('payload.title') === 'Assistant' &&
      leg.get('payload.body') === WATCHDOG_OUTAGE_PUSH_BODY
    );
  }
  if (
    data?.route !== 'chat' ||
    data.agentId !== owner ||
    data.conversationId !== message.conversationId
  )
    return false;
  if (mode === 'leave-by' || target.kind === 'sweep-recovery') {
    return (
      leg.get('payload.purpose') === (mode === 'leave-by' ? 'leave-by' : undefined) &&
      leg.get('payload.category') === 'ASSISTANT_PULSE_REVIEW' &&
      data.taskId === undefined &&
      data.messageId === message.id &&
      data.messageKind === 'pulse-review' &&
      data.commitmentMessageId === undefined &&
      data.commitmentId === undefined &&
      data.commitmentDueAt === undefined
    );
  }
  if (data.taskId !== message.taskId) return false;
  if (mode === 'commitment') {
    const due = typeof data.commitmentDueAt === 'string' ? new Date(data.commitmentDueAt) : null;
    return (
      data.messageId === undefined &&
      data.messageKind === undefined &&
      data.commitmentMessageId === message.id &&
      typeof data.commitmentId === 'string' &&
      !!due &&
      Number.isFinite(+due) &&
      data.commitmentDueAt === due.toISOString() &&
      commitmentDueMomentKey(data.commitmentId, due) === momentKey
    );
  }
  return (
    data.commitmentMessageId === undefined &&
    data.messageId === message.id &&
    data.messageKind === (mode === 'review' ? 'pulse-review' : undefined)
  );
}

function settledPush(
  leg: DocumentSnapshot,
  key: string,
  owner: string,
  target: Target,
  asOf: Date,
): SettledPushOutcome {
  return matchesTarget(leg, target, owner)
    ? exactSettledPushLeg(
        leg,
        key,
        owner,
        target.message.createdAt,
        asOf,
        target.mode === 'watchdog' ? 'interrupt' : 'ambient',
      )
    : 'unknown';
}

/** Read only the canonical push legs for the already qualified saved Pulse cohort. */
export async function readPulsePhoneOutcomes(
  tx: Transaction,
  store: InstallationStore,
  owner: string,
  asOf: Date,
  targets: readonly Target[],
): Promise<PulsePhoneOutcomeCounts[]> {
  const keyed = targets.map((target) => ({
    target,
    key:
      target.mode === 'leave-by'
        ? target.deliveryKey
        : notificationOutboxDeliveryKey(
            owner,
            // Recovery and outage notices pass their occurrence key directly.
            target.kind === 'sweep-recovery' || target.mode === 'watchdog'
              ? target.momentKey
              : notificationDeliveryKey('pulse-notice', target.momentKey),
          ),
  }));
  const byKey = new Map<string, Target>();
  const conflicting = new Set<string>();
  for (const { key, target } of keyed) {
    if (!key || conflicting.has(key)) continue;
    if (byKey.has(key)) {
      conflicting.add(key);
      byKey.delete(key);
    } else byKey.set(key, target);
  }
  const keys = [...byKey.keys()];
  const watchdogKeys = keys.filter((key) => byKey.get(key)?.mode === 'watchdog');
  const cardKeys = keys.filter((key) => byKey.get(key)?.mode !== 'watchdog');
  const legs = new Map<string, SettledPushOutcome[]>();
  const batchSize = 30;
  // Keep generic outage payload verification separate so card bodies are never read.
  for (const group of [cardKeys, watchdogKeys]) {
    for (let i = 0; i < group.length; i += batchSize) {
      const batch = group.slice(i, i + batchSize);
      const maxLegs = batch.length * 20;
      const rows = await tx.get(
        store
          .collection('notificationOutbox')
          .where('deliveryKey', 'in', batch)
          .select(
            ...settledPushLegFields,
            'payload.purpose',
            'payload.category',
            ...(group === watchdogKeys
              ? ['payload.data', 'payload.title', 'payload.body']
              : [
                  'payload.data.route',
                  'payload.data.agentId',
                  'payload.data.conversationId',
                  'payload.data.taskId',
                  'payload.data.messageId',
                  'payload.data.messageKind',
                  'payload.data.commitmentMessageId',
                  'payload.data.commitmentId',
                  'payload.data.commitmentDueAt',
                ]),
          )
          .limit(maxLegs + 1),
      );
      if (rows.size > maxLegs) continue;
      for (const row of rows.docs) {
        const key = row.get('deliveryKey');
        const target = byKey.get(key);
        if (!target || row.get('adapter') !== 'push') continue;
        const results = legs.get(key) ?? [];
        results.push(settledPush(row, key, owner, target, asOf));
        legs.set(key, results);
      }
    }
  }
  const counts = new Map<PhoneKind, PulsePhoneOutcomeCounts>();
  for (const {
    key,
    target: { kind },
  } of keyed) {
    const row = counts.get(kind) ?? {
      kind,
      saved: 0,
      acknowledged: 0,
      skipped: 0,
      failed: 0,
      unknown: 0,
    };
    row.saved++;
    row[summarizeSettledPushLegs((key && legs.get(key)) || [])]++;
    counts.set(kind, row);
  }
  return [...counts.values()];
}
