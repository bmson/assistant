import {
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  type ReadSavedPulseDeliveryClaims,
} from '@assistant/persistence';

// These producers share proactiveMoments for pacing and deduplication.
const nonPulseKinds = new Set(['delivery-today', 'sweep-recovery', 'watchdog-outage']);

const labels = {
  'event-lead': 'Upcoming events',
  'mail-action': 'Mail actions',
  'practice-change': 'Practice changes',
  'bill-due': 'Bills due',
  'commitment-due': 'Commitments due',
  'situation-change': 'Plan needs review',
  'thanksgiving-pack': 'Thanksgiving plans',
  'trip-pack': 'Trip plans',
  'calendar-unverified': 'Unverified calendar changes',
  'calendar-cancelled': 'Calendar cancellations',
  'calendar-moved': 'Calendar moves',
  'calendar-declined': 'Declined calendar events',
  other: 'Other Pulse kinds',
} as const;

export async function savedPulseDeliveriesView(
  read: ReadSavedPulseDeliveryClaims,
  agentId: string,
  asOf: Date,
) {
  const rows = await read(agentId, asOf);
  if (rows.length > pulseDeliveryReadLimit)
    throw new Error('Pulse delivery read exceeded its bound');

  const occurrences = new Map<string, PulseDeliveryClaim>();
  for (const row of rows) {
    if (
      typeof row.momentKey !== 'string' ||
      !row.momentKey.trim() ||
      typeof row.kind !== 'string' ||
      !row.kind.trim() ||
      typeof row.hasSavedNotice !== 'boolean'
    ) {
      throw new Error('Invalid Pulse delivery record');
    }
    if (nonPulseKinds.has(row.kind)) continue;
    const previous = occurrences.get(row.momentKey);
    if (previous && previous.kind !== row.kind)
      throw new Error('Conflicting Pulse kinds for one occurrence');
    if (!previous || row.hasSavedNotice) occurrences.set(row.momentKey, row);
  }

  const counts = new Map<string, { delivered: number; recordOnly: number }>();
  let delivered = 0;
  for (const row of occurrences.values()) {
    const key = Object.hasOwn(labels, row.kind) ? row.kind : 'other';
    const count = counts.get(key) ?? { delivered: 0, recordOnly: 0 };
    if (row.hasSavedNotice) {
      delivered++;
      count.delivered++;
    } else count.recordOnly++;
    counts.set(key, count);
  }
  return {
    delivered,
    recordOnly: occurrences.size - delivered,
    byKind: Object.entries(labels).flatMap(([kind, label]) => {
      const count = counts.get(kind);
      return count ? [{ label, ...count }] : [];
    }),
  };
}
