import { notificationOutboxLegId } from '@assistant/persistence';
import type { DocumentSnapshot } from '@google-cloud/firestore';
import { decodeRecord, documentKey } from './store.js';

export type SettledPushOutcome = 'acknowledged' | 'skipped' | 'failed' | 'unknown';
export type SettledPushCounts = { saved: number } & Record<SettledPushOutcome, number>;

export const settledPushLegFields = [
  'id',
  'agentId',
  'deliveryKey',
  'adapter',
  'legKey',
  'payload.urgency',
  'createdAt',
  'finishedAt',
  'attempts',
  'status',
  'retryable',
  'leaseToken',
  'leaseUntil',
  'providerMessageId',
] as const;

export function exactSettledPushLeg(
  leg: DocumentSnapshot,
  key: string,
  owner: string,
  savedAt: Date,
  asOf: Date,
  urgency: 'ambient' | 'interrupt' = 'ambient',
): SettledPushOutcome {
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
    // The sender omits urgency for interrupts.
    leg.get('payload.urgency') !== (urgency === 'ambient' ? 'ambient' : undefined) ||
    !(created instanceof Date && finished instanceof Date) ||
    !(savedAt <= created && created <= finished && finished < asOf) ||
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

export function summarizeSettledPushLegs(
  results: readonly SettledPushOutcome[],
): SettledPushOutcome {
  if (results.includes('acknowledged')) return 'acknowledged';
  if (!results.length || results.includes('unknown')) return 'unknown';
  return results.includes('failed') ? 'failed' : 'skipped';
}
