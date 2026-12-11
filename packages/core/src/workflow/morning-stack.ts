import { createHash } from 'node:crypto';
import {
  type BriefingDelivery,
  eligibleRankedPromise,
  type GroundedBill,
  inMomentHorizon,
  morningPromiseRevision,
  ownerLocalDay,
  type Records,
} from '@assistant/persistence';
import { collapseWhitespace, ownerDateTime, truncateAtBoundary } from '../owner-text.js';
import type { EventSalience } from '../proactive/calendar-salience.js';
import type { BriefingCalendarEvent } from './briefing.js';
import { canonicalOccurrenceGroups, verifiedPersonalCommitment } from './calendar-relationship.js';
import { hasVerifiedEventStart } from './outdoor-event-weather.js';

export const MORNING_STACK_TARGET = 3;
const MAX_CARDS = 7;
const text = (value: string) => truncateAtBoundary(collapseWhitespace(value), 180);

function moment(
  id: string,
  category: 'calendar' | 'commitment' | 'email',
  due: number,
  title: string,
  why: string,
  nextStep: string,
  timeZone: string,
) {
  return {
    due,
    part: {
      type: 'data-card' as const,
      data: {
        kind: 'proactive-alert' as const,
        id,
        category,
        title,
        urgencyLabel: 'Today',
        summary: why,
        details: [{ label: 'Next step', value: nextStep }],
        timeZone,
      },
    },
  };
}

function withDeliveryDate(shipment: ReturnType<typeof moment>, deliveryDate: string) {
  shipment.part.data.details.push({ label: 'Delivery date', value: deliveryDate });
  return shipment;
}

export function morningCommitmentKey(row: Records['commitments']) {
  return `morning-commitment:${row.id}:${row.dueAt?.getTime()}`;
}

export function selectMorningStack(input: {
  now: Date;
  timeZone: string;
  deliveries: readonly BriefingDelivery[];
  groundedBill: GroundedBill | null;
  promiseNomination?: string | null;
  commitments: readonly Records['commitments'][];
  calendar: readonly EventSalience[];
  displayEvent: (event: BriefingCalendarEvent) => BriefingCalendarEvent;
}) {
  const { now, timeZone } = input;
  const today = ownerLocalDay(timeZone, now);
  // Preserve the due-this-morning invoice even when timed items fill the stack.
  const bill = input.groundedBill;
  const invoice = bill
    ? [
        moment(
          bill.momentKey,
          'email',
          -Infinity,
          `Invoice ${bill.invoice.invoiceId}`,
          `${new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: bill.invoice.currency,
          }).format(bill.invoice.amountMinor / 100)} due today · ${bill.invoice.issuer}`,
          'Review the invoice.',
          timeZone,
        ),
      ]
    : [];
  const shipments = input.deliveries.map(({ momentKey, shipmentReference, deliveryDate }) =>
    withDeliveryDate(
      moment(
        momentKey,
        'email',
        Infinity,
        `Delivery ${shipmentReference} expected today`,
        `The carrier moved the delivery to ${deliveryDate}.`,
        'Is someone home?',
        timeZone,
      ),
      deliveryDate,
    ),
  );
  const commitments = input.commitments.flatMap((row) => {
    if (!eligibleRankedPromise(row, now)) return [];
    const dueToday = ownerLocalDay(timeZone, row.dueAt) === today;
    if (!dueToday && !inMomentHorizon(row.dueAt, now, 'digest')) return [];
    const due = row.dueAt.toISOString();
    return [
      moment(
        morningCommitmentKey(row),
        'commitment',
        input.promiseNomination === morningPromiseRevision(row) ? -1 : row.dueAt.getTime(),
        text(row.title),
        `An open commitment due ${ownerDateTime(due, timeZone, now)}.`,
        text(row.nextAction),
        timeZone,
      ),
    ].map((candidate) => {
      if (!dueToday) candidate.part.data.urgencyLabel = 'Upcoming';
      return candidate;
    });
  });
  const calendar = input.calendar.filter(
    ({ event }) =>
      event.calendarId &&
      event.eventId &&
      event.status === 'confirmed' &&
      hasVerifiedEventStart(event) &&
      verifiedPersonalCommitment({ ...event }) &&
      Date.parse(event.start) >= now.getTime() &&
      ownerLocalDay(timeZone, new Date(event.start)) === today,
  );
  const calendarMoments = canonicalOccurrenceGroups(calendar.map(({ event }) => event)).flatMap(
    (group) => {
      const event = group.sort((a, b) =>
        `${a.calendarId}|${a.eventId}`.localeCompare(`${b.calendarId}|${b.eventId}`),
      )[0];
      if (!event) return [];
      const score = calendar.find((candidate) => candidate.event === event);
      if (!score) return [];
      const display = input.displayEvent(event);
      const key = createHash('sha256')
        .update(JSON.stringify([event.calendarId, event.eventId, event.start]))
        .digest('hex');
      return [
        moment(
          `morning-calendar:${key}`,
          'calendar',
          Date.parse(event.start),
          text(display.summary),
          `${ownerDateTime(event.start, timeZone, now)} · ${text(score.reasons.join(', '))}`,
          'Review the event in Calendar.',
          timeZone,
        ),
      ];
    },
  );

  const ranked = [...invoice, ...shipments, ...commitments, ...calendarMoments].sort(
    (a, b) => a.due - b.due || a.part.data.id.localeCompare(b.part.data.id),
  );
  return [...new Map(ranked.map(({ part }) => [part.data.id, part])).values()].slice(0, MAX_CARDS);
}
