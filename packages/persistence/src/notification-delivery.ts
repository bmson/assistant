import { createHash } from 'node:crypto';
import type { SmsDeliveryAccounting } from './sms-segments.js';

/**
 * Outcome of one owner-facing notification leg. `delivered` means the local
 * sink persisted the notice or a provider acknowledged it; it never means the
 * owner read it. `unknown` is a transport ambiguity and is not safe to retry
 * automatically without a durable provider idempotency key.
 */
export type OwnerNoticePurpose =
  | 'answer-ready'
  | 'task-attention'
  | 'application-confirmation-review'
  | 'leave-now'
  | 'leave-by'
  | 'watchdog-outage'
  | 'health-canary';

/** Navigation identity from an admitted Pulse mail card, scoped to its publisher. */
export interface PulseMailNotificationTarget {
  agentId: string;
  messageId: string;
  resolutionVersion?: number;
}

/** Identity of the saved Pulse due occurrence, carried only for Open. */
export interface PulseCommitmentNotificationTarget {
  agentId: string;
  messageId: string;
  commitmentId: string;
  dueAt: string;
  expectedUpdatedAt?: string;
}

export type SavedNotificationMessageKind =
  | 'briefing'
  | 'reminder'
  | 'topic-watch'
  | 'web-watch-stopped'
  | 'pulse-review'
  | 'mission-report'
  | 'application-notice'
  | 'answer-ready'
  | 'graph-curiosity'
  | 'forwarded-mail';

export function isSavedNotificationMessageKind(
  value: unknown,
): value is SavedNotificationMessageKind {
  return (
    value === 'briefing' ||
    value === 'reminder' ||
    value === 'topic-watch' ||
    value === 'web-watch-stopped' ||
    value === 'pulse-review' ||
    value === 'mission-report' ||
    value === 'application-notice' ||
    value === 'answer-ready' ||
    value === 'graph-curiosity' ||
    value === 'forwarded-mail'
  );
}

/** Pulse notices whose saved cards offer review without a notification-side decision. */
export function isPulseReviewNotificationCard(card: {
  kind?: unknown;
  id?: unknown;
  category?: unknown;
}): boolean {
  if (card.kind !== 'proactive-alert' || typeof card.id !== 'string') return false;
  switch (card.category) {
    case 'event':
      // Practice changes use the originating mail key, but are event cards.
      return (
        /^calendar-conflict:[a-f0-9]{64}$/u.test(card.id) ||
        /^(event-lead|calendar-(unverified|cancelled|moved|declined)|mail-action|leave-by):.+/.test(
          card.id,
        )
      );
    case 'email':
      return card.id.startsWith('bill-due:');
    case 'commitment':
      return card.id.startsWith('situation-change:');
    case 'activity':
      return /^sweep-recovery:\d{1,16}$/.test(card.id);
    default:
      return false;
  }
}

/** Navigation identity returned by a committed proactive chat publication. */
export interface SavedMessageNotificationTarget {
  kind: SavedNotificationMessageKind;
  agentId: string;
  conversationId: string;
  messageId: string;
  reminderOccurrenceActions?: true | 'done-only';
  /** Only an active version-zero invoice in this saved Pulse review can carry Snooze. */
  invoiceSnoozeCardId?: string;
  /** Internal cutoff for an initial or retried phone interruption. */
  calendarConflict?: { cardId: string; cutoffAt: number };
}

export function isSavedNotificationMessageId(
  kind: SavedNotificationMessageKind,
  value: string,
): boolean {
  const id = kind === 'briefing' ? value.replace(/^briefing:/i, '') : value;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export interface SavedNoticeLookup {
  agentId: string;
  conversationId: string;
  channelMessageId: string;
  text: string;
}

/** The native transcript must be able to render the saved notice itself. */
export function matchesSavedNoticeText(parts: unknown, text: string): boolean {
  if (!text.trim() || !Array.isArray(parts) || parts.length !== 1) return false;
  const [part] = parts as Array<{ type?: unknown; text?: unknown } | null>;
  return part?.type === 'text' && part.text === text;
}

/** A freshly published briefing card whose initial action version is zero. */
export interface ShipmentNotificationTarget {
  agentId: string;
  messageId: string;
  cardId: string;
}

export const HEALTH_CANARY_PUSH_TEXT = 'Assistant needs attention. Open the app to review.';

export function healthCanaryDeliveryDay(key: string): string | null {
  return /^health-canary:(\d{4}-\d{2}-\d{2})$/.exec(key)?.[1] ?? null;
}

export const WATCHDOG_OUTAGE_PUSH_BODY =
  'Scheduled checks need attention. Open Assistant for details.';

export const WATCHDOG_OUTAGE_TEXT = {
  sweep: 'Scheduled checks have been unavailable for at least 30 minutes.',
  briefing: 'The daily briefing is overdue. No scheduled briefing has completed within 26 hours.',
};

export function isWatchdogOutageDeliveryKey(key: string): boolean {
  return /^watchdog-outage:(?:\d{1,16}|briefing:[a-f0-9-]{36})$/.test(key);
}

export type NotificationLegStatus =
  | 'delivered'
  | 'held'
  | 'pending'
  | 'skipped'
  | 'failed'
  | 'unknown';

export type NotificationLegResult = {
  /** Stable channel name such as `dashboard`, `sms`, or `push`. */
  channel: string;
  status: NotificationLegStatus;
  /** Safe operational detail, never provider credentials or message content. */
  reason?: string;
  smsAccounting?: SmsDeliveryAccounting;
};

export type NotificationDeliveryResult = {
  legs: readonly NotificationLegResult[];
};

export function notificationLegEntry(
  channel: string,
  status: NotificationLegStatus,
  reason?: string,
  smsAccounting?: SmsDeliveryAccounting,
): NotificationLegResult {
  return {
    channel,
    status,
    ...(reason ? { reason } : {}),
    ...(smsAccounting ? { smsAccounting } : {}),
  };
}

export function notificationLeg(
  channel: string,
  status: NotificationLegStatus,
  reason?: string,
  smsAccounting?: SmsDeliveryAccounting,
): NotificationDeliveryResult {
  return { legs: [notificationLegEntry(channel, status, reason, smsAccounting)] };
}

export function hasEffectiveNotificationDelivery(
  result: NotificationDeliveryResult | void | undefined,
): boolean {
  return result?.legs.some((leg) => leg.status === 'delivered') ?? false;
}

/** Opaque stable key: source text and destinations never appear in stored IDs. */
export function notificationDeliveryKey(namespace: string, ...identity: string[]): string {
  if (!namespace.trim() || identity.some((value) => !value.trim()))
    throw new Error('notification delivery identity is incomplete');
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return `${namespace}:${digest}`;
}

export function notificationOutboxDeliveryKey(agentId: string, deliveryKey: string): string {
  return notificationDeliveryKey('outbox', agentId, deliveryKey);
}

/** The whole saved Morning Briefing owns one notification, including the shipment variant. */
export function morningBriefingNotificationKey(taskId: string, messageId: string): string {
  return notificationDeliveryKey('morning-briefing', taskId, messageId);
}

/** Stable dashboard message identity for one durable outbox leg, shared with erasure cleanup. */
export function notificationDashboardMessageId(
  agentId: string,
  deliveryKey: string,
  legKey: string,
): string {
  if (!agentId.trim() || !deliveryKey.trim() || !legKey.trim())
    throw new Error('dashboard notification identity is incomplete');
  return `notification:${createHash('sha256')
    .update(`${agentId}\u0000${deliveryKey}\u0000${legKey}`)
    .digest('hex')}`;
}
