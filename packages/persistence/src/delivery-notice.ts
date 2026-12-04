import { z } from 'zod';
import { briefingMessageKey, savedBriefingMatches, scheduledBriefingIdentity } from './briefing.js';
import { type BriefingDelivery, briefingDeliveryFromSource } from './briefing-delivery.js';
import type { Records } from './records.js';
import { deliverySignalId, prepareDeliverySignal, type Signal } from './signals.js';

const cardSchema = z.object({
  type: z.literal('data-card'),
  data: z.object({
    kind: z.literal('proactive-alert'),
    category: z.literal('email'),
    id: z.string().regex(/^delivery-today:gmail:[^\s/]{1,180}$/),
    title: z.string(),
    details: z.array(z.object({ label: z.string(), value: z.string() })),
    deliveryDecision: z.unknown().optional(),
  }),
});

export const deliveryNoticeChoice = z
  .object({
    operationId: z.uuid(),
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    decision: z.enum(['snooze', 'done']),
  })
  .strict();

const decisionSchema = deliveryNoticeChoice.extend({
  snoozedUntil: z.iso.datetime().nullable(),
});

export type DeliveryNoticeChoice = z.infer<typeof deliveryNoticeChoice>;
export type DeliveryNoticeState = {
  status: 'active' | 'snoozed' | 'done' | 'past';
  version: number;
  operationId: string | null;
  snoozedUntil: string | null;
  canSnooze: boolean;
  timeZone: string;
};

export type DeliveryNoticeTarget = {
  agentId: string;
  conversationId: string;
  messageId: string;
  cardId: string;
  choice?: DeliveryNoticeChoice;
};

function readDeliveryNoticeCard(parts: readonly unknown[], cardId: string) {
  const matches = parts.flatMap((part, index) => {
    const parsed = cardSchema.safeParse(part);
    return parsed.success && parsed.data.data.id === cardId
      ? [{ data: parsed.data.data, index }]
      : [];
  });
  const [match] = matches;
  if (!match || matches.length !== 1) return null;
  const { data, index } = match;
  const dates = data.details.filter(({ label }) => label === 'Delivery date');
  const date = z.iso.date().safeParse(dates[0]?.value);
  if (dates.length !== 1 || !date.success) return null;
  const decision = decisionSchema.safeParse(data.deliveryDecision);
  if (data.deliveryDecision !== undefined && !decision.success) return null;
  return { data, index, date: date.data, decision: decision.success ? decision.data : null };
}

/** Only the sole shipment with an exact actionable card in the published message gets buttons. */
export function publishedShipmentCardId(parts: unknown, deliveries?: readonly BriefingDelivery[]) {
  if (!Array.isArray(parts) || deliveries?.length !== 1) return;
  const [delivery] = deliveries;
  if (!delivery) return;
  const card = readDeliveryNoticeCard(parts, delivery.momentKey);
  if (card?.date === delivery.deliveryDate && !card.decision) return delivery.momentKey;
}

export function savedDeliveryNotice(
  message: Pick<
    Records['messages'],
    'id' | 'parts' | 'role' | 'origin' | 'taskId' | 'channelMessageId' | 'hiddenAt'
  >,
  task: Pick<Records['tasks'], 'id' | 'agentId' | 'trigger' | 'createdAt'>,
  target: DeliveryNoticeTarget,
) {
  if (
    task.agentId !== target.agentId ||
    !scheduledBriefingIdentity(task) ||
    message.hiddenAt ||
    (message.channelMessageId !== briefingMessageKey(task.id) &&
      message.id !== briefingMessageKey(task.id)) ||
    !savedBriefingMatches(message, task.id) ||
    !Array.isArray(message.parts)
  )
    return null;
  const match = readDeliveryNoticeCard(message.parts, target.cardId);
  if (!match) return null;
  const { data, index, date, decision } = match;
  return {
    index,
    parts: message.parts as unknown[],
    date,
    title: data.title,
    channelMessageId: data.id.slice('delivery-today:'.length),
    momentKey: data.id,
    decision,
  };
}

type Notice = NonNullable<ReturnType<typeof savedDeliveryNotice>>;

export function deliveryNoticeSignalIds(ingest: Records['emailIngest'], text: string) {
  const fact =
    ingest.admittedSourceId && prepareDeliverySignal(ingest, text, ingest.admittedSourceId);
  return fact ? [fact.id, deliverySignalId({ ...fact, replaces: fact.id })] : [];
}

export function currentDeliveryNotice(
  notice: Notice,
  target: DeliveryNoticeTarget,
  ingest: Records['emailIngest'],
  text: string,
  signals: Signal[],
  moment: Pick<Records['proactiveMoments'], 'agentId' | 'kind' | 'momentKey' | 'deliveredAt'>,
  now: Date,
  timeZone: string,
) {
  if (
    moment.agentId !== target.agentId ||
    moment.kind !== 'delivery-today' ||
    moment.momentKey !== notice.momentKey ||
    !(moment.deliveredAt instanceof Date) ||
    localDay(moment.deliveredAt, timeZone) !== notice.date
  )
    return false;
  return signals.some((signal) => {
    const source = briefingDeliveryFromSource(
      signal,
      ingest,
      text,
      target.agentId,
      notice.date,
      now,
    );
    return (
      source &&
      source.momentKey === notice.momentKey &&
      notice.title === `Delivery ${source.shipmentReference} expected today`
    );
  });
}

function localDay(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone }).format(date);
}

export function decideSavedDeliveryNotice(
  notice: Notice,
  choice: DeliveryNoticeChoice | undefined,
  now: Date,
  timeZone: string,
): { state: DeliveryNoticeState; parts?: unknown[] } {
  const until = new Date(now.getTime() + 30 * 60_000);
  const today = localDay(now, timeZone) === notice.date;
  const canSnooze = today && localDay(until, timeZone) === notice.date;
  const read = (decision: Notice['decision']): DeliveryNoticeState => ({
    status:
      decision?.decision === 'done'
        ? 'done'
        : decision?.snoozedUntil && Date.parse(decision.snoozedUntil) > now.getTime()
          ? 'snoozed'
          : today
            ? 'active'
            : 'past',
    version: decision ? decision.expectedVersion + 1 : 0,
    operationId: decision?.operationId ?? null,
    snoozedUntil: decision?.snoozedUntil ?? null,
    canSnooze,
    timeZone,
  });
  const state = read(notice.decision);
  if (
    !choice ||
    choice.operationId === state.operationId ||
    choice.expectedVersion !== state.version ||
    state.status !== 'active' ||
    (choice.decision === 'snooze' && !canSnooze)
  )
    return { state };

  const decision = {
    ...choice,
    snoozedUntil: choice.decision === 'snooze' ? until.toISOString() : null,
  };
  const part = notice.parts[notice.index] as { data: object };
  const parts = notice.parts.slice();
  parts[notice.index] = { ...part, data: { ...part.data, deliveryDecision: decision } };
  return { state: read(decision), parts };
}
