import {
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  type ReadPulseDeliveryClaims,
} from '@assistant/persistence';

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
  'delivery-today': 'Delivery expected today',
  'sweep-recovery': 'Scheduled checks resumed',
  'watchdog-outage': 'Watchdog outage',
  other: 'Other proactive kinds',
} as const;

export async function pulseDeliveriesView(
  read: ReadPulseDeliveryClaims,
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
