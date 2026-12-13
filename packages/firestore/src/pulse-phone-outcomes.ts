import {
  commitmentDueMomentKey,
  isPulseReviewNotificationCard,
  notificationDeliveryKey,
  notificationOutboxDeliveryKey,
  notificationOutboxLegId,
  type PulseRatingKind,
  type Records,
  savedLeaveTripPhoneDeliveryKey,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

type Outcome = 'acknowledged' | 'skipped' | 'failed' | 'unknown';

export type PulsePhoneOutcomeCounts = {
  kind: PulseRatingKind;
  saved: number;
} & Record<Outcome, number>;

type Target = {
  kind: PulseRatingKind;
  momentKey: string;
  message: Records['messages'];
} & ({ mode: 'mail' | 'commitment' | 'review' } | { mode: 'leave-by'; deliveryKey: string | null });

export function pulsePhoneTarget(
  moment: { momentKey: string; kind: PulseRatingKind },
  message: Records['messages'],
): Target | null {
  const { momentKey, kind } = moment;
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
  const card = message.parts.find(
    (part) => part?.type === 'data-card' && part.data?.id === momentKey,
  );
  return card && isPulseReviewNotificationCard(card.data)
    ? { mode: 'review', kind, momentKey, message }
    : null;
}

function matchesTarget(leg: DocumentSnapshot, target: Target, owner: string): boolean {
  const { message, mode, momentKey } = target;
  const data = leg.get('payload.data');
  if (
    data?.route !== 'chat' ||
    data.agentId !== owner ||
    data.conversationId !== message.conversationId
  )
    return false;
  if (mode === 'leave-by') {
    return (
      leg.get('payload.purpose') === 'leave-by' &&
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
): Outcome {
  const legKey: unknown = leg.get('legKey');
  if (typeof legKey !== 'string' || !/^push:[a-f0-9]{64}$/u.test(legKey)) return 'unknown';
  const legId = notificationOutboxLegId(owner, key, legKey);
  const created = decodeRecord<Date | undefined>(leg.get('createdAt'));
  const finished = decodeRecord<Date | undefined>(leg.get('finishedAt'));
  const attempts: unknown = leg.get('attempts');
  if (
    leg.get('id') !== legId ||
    leg.id !== documentKey(legId) ||
    leg.get('agentId') !== owner ||
    leg.get('deliveryKey') !== key ||
    leg.get('payload.urgency') !== 'ambient' ||
    !matchesTarget(leg, target, owner) ||
    !(created instanceof Date && finished instanceof Date) ||
    !(target.message.createdAt <= created && created <= finished && finished < asOf) ||
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    leg.get('retryable') !== false ||
    leg.get('leaseToken') !== null ||
    leg.get('leaseUntil') !== null
  )
    return 'unknown';

  const status: unknown = leg.get('status');
  const acknowledgment: unknown = leg.get('providerMessageId');
  if (status === 'skipped' || status === 'failed')
    return acknowledgment === null ? status : 'unknown';
  return status === 'delivered' && typeof acknowledgment === 'string' && acknowledgment.trim()
    ? 'acknowledged'
    : 'unknown';
}

function summarizeLegs(results: readonly Outcome[]): Outcome {
  if (results.includes('acknowledged')) return 'acknowledged';
  if (!results.length || results.includes('unknown')) return 'unknown';
  return results.includes('failed') ? 'failed' : 'skipped';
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
            notificationDeliveryKey('pulse-notice', target.momentKey),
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
  const legs = new Map<string, Outcome[]>();
  const batchSize = 30;
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    const maxLegs = batch.length * 20;
    const rows = await tx.get(
      store
        .collection('notificationOutbox')
        .where('deliveryKey', 'in', batch)
        .select(
          'id',
          'agentId',
          'deliveryKey',
          'adapter',
          'legKey',
          'payload.urgency',
          'payload.purpose',
          'payload.category',
          'payload.data.route',
          'payload.data.agentId',
          'payload.data.conversationId',
          'payload.data.taskId',
          'payload.data.messageId',
          'payload.data.messageKind',
          'payload.data.commitmentMessageId',
          'payload.data.commitmentId',
          'payload.data.commitmentDueAt',
          'createdAt',
          'finishedAt',
          'attempts',
          'status',
          'retryable',
          'leaseToken',
          'leaseUntil',
          'providerMessageId',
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
  const counts = new Map<PulseRatingKind, PulsePhoneOutcomeCounts>();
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
    row[summarizeLegs((key && legs.get(key)) || [])]++;
    counts.set(kind, row);
  }
  return [...counts.values()];
}
