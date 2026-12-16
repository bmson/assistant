import { truncateAtBoundary } from '@assistant/core/owner-text';
import { leaveTripPushDeadline } from '@assistant/core/proactive/leave-trip';
import type {
  ActiveDeviceToken,
  DeviceTokenRepository,
  ExecutionContextRepository,
  LeaveTripCalendarReader,
  LeaveTripPhoneTarget,
  LeaveTripRepository,
  NotificationOutboxLeg,
  NotificationOutboxRepository,
  NotificationOutboxSendResult,
  NudgePolicyRepository,
  OwnerNoticePurpose,
  PingDecision,
  ProactiveCanaryRepository,
  PulseCommitmentNotificationTarget,
  PulseMailNotificationTarget,
  SavedMessageNotificationTarget,
  ShipmentNotificationTarget,
} from '@assistant/persistence';
import {
  billNoticeCardId,
  commitmentCanSnoozeForOneHour,
  commitmentReminderOperationId,
  commitmentSnoozeOperationId,
  drainNotificationOutbox,
  HEALTH_CANARY_PUSH_TEXT,
  healthCanaryDeliveryDay,
  isCanonicalNotificationDueAt,
  isSavedNotificationMessageId,
  isSavedNotificationMessageKind,
  isWatchdogOutageDeliveryKey,
  LEAVE_TRIP_PUSH_TEXT,
  type NotificationDeliveryResult,
  type NotificationLegResult,
  notificationDeliveryKey,
  notificationLeg,
  ownerLocalDay,
  ownerLocalMidnightUtc,
  PULSE_MAIL_RESOLUTION_CATEGORY,
  pulseMailResolutionTarget,
  pulseNoticeMessageId,
  pushDeviceKey,
  reminderOccurrenceOperation,
  sendNotificationOutboxLeg,
  WATCHDOG_OUTAGE_PUSH_BODY,
  WATCHDOG_OUTAGE_TEXT,
} from '@assistant/persistence';
import type { ApnsClient } from '@assistant/tools/modules/push';
import { AmbiguousApnsDeliveryError } from '@assistant/tools/modules/push';

export interface PushChannelDeps {
  apns: ApnsClient;
  devices: Pick<DeviceTokenRepository, 'listActive' | 'invalidate'>;
  notificationOutbox: NotificationOutboxRepository;
  /** The owner the notices belong to: their id selects devices, their name titles the alert. */
  owner: () => Promise<{ id: string; name: string }>;
  loadTask?: ExecutionContextRepository['getTask'];
  admitAmbientSleepWindow?: (agentId: string, now: Date) => Promise<PingDecision>;
  admitAnswerReady?: (deliveryKey: string, now: Date) => Promise<PingDecision>;
  admitHealthCanary?: (deliveryKey: string, day: string, now: Date) => Promise<PingDecision | null>;
  admitLeaveTrip?: (
    agentId: string,
    deliveryKey: string,
    target: LeaveTripPhoneTarget,
    now: Date,
  ) => Promise<{ expiresAt: number; decision: PingDecision } | null>;
  isWatchdogEpisodeActive?: (agentId: string, outboxKey: string) => Promise<boolean>;
  admitWatchdog?: (deliveryKey: string, now: Date) => Promise<PingDecision>;
}

function privatePushRoute(agentId: string, healthCanary: boolean): Record<string, string> {
  return healthCanary
    ? { route: 'settings', section: 'noticing', agentId }
    : { route: 'chat', agentId };
}

export function healthCanaryAdmission(
  owner: () => Promise<{ id: string; timezone: string }>,
  policy: NudgePolicyRepository,
  canaries?: ProactiveCanaryRepository,
): NonNullable<PushChannelDeps['admitHealthCanary']> {
  return async (deliveryKey, day, now) => {
    const agent = await owner();
    if (
      ownerLocalDay(agent.timezone, now) !== day ||
      !canaries ||
      !(await canaries.hasOpenAlert(agent.id, ownerLocalMidnightUtc(agent.timezone, now)))
    )
      return null;
    return policy.evaluate(agent, {
      urgency: 'ambient',
      channel: notificationDeliveryKey('health-canary', deliveryKey),
      now,
    });
  };
}

export function leaveTripPushAdmission(
  owner: () => Promise<{ id: string; timezone: string }>,
  policy: NudgePolicyRepository,
  trips: LeaveTripRepository,
  calendar: LeaveTripCalendarReader,
): NonNullable<PushChannelDeps['admitLeaveTrip']> {
  return async (agentId, deliveryKey, target, now) => {
    const agent = await owner();
    if (agent.id !== agentId) return null;
    const expiresAt = await leaveTripPushDeadline(
      trips,
      calendar,
      agentId,
      deliveryKey,
      now,
      target,
    );
    const policyTime = new Date(Math.max(+now, Date.now()));
    if (expiresAt === null || +policyTime >= expiresAt) return null;
    const decision = await policy.evaluate(agent, {
      urgency: 'ambient',
      channel: notificationDeliveryKey('leave-by', deliveryKey),
      now: policyTime,
    });
    if (decision.deliver && !(await trips.deliveryRecord(agentId, deliveryKey, target)))
      return null;
    return { decision, expiresAt };
  };
}

/**
 * Push bodies are glanceable plain text: markdown stays on the dashboard.
 *
 * The final cut is word-aware. A notification is the whole message on a lock
 * screen — there is no "tap to see the rest of the sentence" — so a body that
 * stopped mid-word read as a truncated bug rather than as a summary, and gave
 * no sign that anything had been dropped.
 */
function plain(text: string, max = 220): string {
  return truncateAtBoundary(text.replace(/\*\*(.+?)\*\*/g, '$1'), max);
}

/** The app's UNNotificationCategory identifiers (NotificationManager.swift). */
const APPROVAL_REVIEW_CATEGORY = 'ASSISTANT_APPROVAL_REVIEW';
const UPDATE_CATEGORY = 'ASSISTANT_UPDATE';
const COMMITMENT_CATEGORY = 'ASSISTANT_COMMITMENT';
const SNOOZABLE_COMMITMENT_CATEGORY = 'ASSISTANT_COMMITMENT_SNOOZABLE';
const PULSE_REVIEW_CATEGORY = 'ASSISTANT_PULSE_REVIEW';
const INVOICE_SNOOZE_CATEGORY = 'ASSISTANT_INVOICE_SNOOZE';
const SHIPMENT_CATEGORY = 'ASSISTANT_SHIPMENT';
const REMINDER_OCCURRENCE_CATEGORY = 'ASSISTANT_REMINDER_OCCURRENCE';
const REMINDER_FOLLOW_UP_CATEGORY = 'ASSISTANT_REMINDER_FOLLOW_UP';
const ANSWER_READY_TTL_MS = 15 * 60_000;
const ANSWER_READY_MAX_ATTEMPTS = 3;

async function deliver(
  deps: PushChannelDeps,
  agentId: string,
  deliveryKey: string,
  alert: {
    title: string;
    body: string;
    category: string;
    data?: Record<string, string>;
    purpose?: 'answer-ready' | 'watchdog-outage' | 'health-canary' | 'leave-by';
    healthCanaryDay?: string;
    calendarConflictCutoffAt?: number;
    urgency?: 'ambient';
  },
  applicationConfirmationNoticeFence?: import('@assistant/persistence').ApplicationConfirmationNoticeFence,
): Promise<NotificationDeliveryResult> {
  if (!deps.apns?.configured()) return notificationLeg('push', 'skipped', 'not-configured');
  const devices = await deps.devices.listActive(agentId);
  if (devices.length === 0) return notificationLeg('push', 'skipped', 'no-active-devices');
  const legs: NotificationLegResult[] = [];
  for (const device of devices) {
    const target = pushTarget(device);
    legs.push(
      await sendNotificationOutboxLeg(
        deps.notificationOutbox,
        {
          agentId,
          deliveryKey,
          legKey: `push:${target.deviceKey}`,
          adapter: 'push',
          destination: target,
          payload: alert,
          ...(applicationConfirmationNoticeFence ? { applicationConfirmationNoticeFence } : {}),
          now: new Date(),
        },
        (row) => sendPushOutboxLeg(deps, row, new Date(), device),
      ),
    );
  }
  return { legs };
}

function pushTarget(device: ActiveDeviceToken): { deviceKey: string; environment: string } {
  return {
    deviceKey: pushDeviceKey(device.token),
    environment: device.environment,
  };
}

function retryAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + Math.min(60 * 60_000, 15_000 * 2 ** Math.max(0, attempts - 1)));
}

function sameMinute(first: number, second: number): boolean {
  return Math.floor(first / 60_000) === Math.floor(second / 60_000);
}

async function ambientSleepDecisionAtDispatch(
  admit: NonNullable<PushChannelDeps['admitAmbientSleepWindow']>,
  agentId: string,
  startedAt: Date,
): Promise<PingDecision> {
  const dispatchTime = () => Math.max(startedAt.getTime(), Date.now());
  // Sleep preferences use minute precision. An allowed read that crossed into
  // another minute can describe the previous side of the boundary.
  for (let attempt = 0; attempt < 2; attempt++) {
    const checkedAt = dispatchTime();
    const decision = await admit(agentId, new Date(checkedAt));
    if (!decision.deliver || sameMinute(checkedAt, dispatchTime())) return decision;
  }
  throw new Error('Sleep-window policy did not settle within the current minute');
}

async function sendPushOutboxLeg(
  deps: PushChannelDeps,
  row: NotificationOutboxLeg,
  startedAt: Date,
  knownDevice?: ActiveDeviceToken,
): Promise<NotificationOutboxSendResult> {
  if (!deps.apns.configured()) return { status: 'skipped', reason: 'push-provider-unavailable' };
  const destination = row.destination as { deviceKey?: unknown; environment?: unknown } | null;
  const alert = row.payload as {
    title?: unknown;
    body?: unknown;
    category?: unknown;
    data?: unknown;
    purpose?: unknown;
    healthCanaryDay?: unknown;
    calendarConflictCutoffAt?: unknown;
    urgency?: unknown;
  } | null;
  if (
    !destination ||
    typeof destination.deviceKey !== 'string' ||
    (destination.environment !== 'sandbox' && destination.environment !== 'production') ||
    !alert ||
    typeof alert.title !== 'string' ||
    typeof alert.body !== 'string' ||
    typeof alert.category !== 'string'
  )
    return { status: 'skipped', reason: 'push-payload-erased-or-invalid' };
  const devices = knownDevice ? [knownDevice] : await deps.devices.listActive(row.agentId);
  const device = devices.find(
    (candidate) =>
      pushTarget(candidate).deviceKey === destination.deviceKey &&
      candidate.environment === destination.environment,
  );
  if (!device) return { status: 'skipped', reason: 'push-device-no-longer-active' };
  const now = new Date(Math.max(startedAt.getTime(), Date.now()));
  const conflictCutoff = alert.calendarConflictCutoffAt;
  if (
    conflictCutoff !== undefined &&
    (alert.category !== PULSE_REVIEW_CATEGORY ||
      alert.urgency !== 'ambient' ||
      typeof conflictCutoff !== 'number' ||
      !Number.isSafeInteger(conflictCutoff) ||
      +now >= conflictCutoff)
  )
    return { status: 'skipped', reason: 'calendar-conflict-expired' };

  // The outbox hashes the episode identity. Older rows without a purpose
  // can only be recognized by their fixed text and main-chat destination.
  const data = alert.data as Record<string, unknown> | undefined;
  const legacyWatchdog =
    alert.purpose === undefined &&
    alert.category === UPDATE_CATEGORY &&
    Object.values(WATCHDOG_OUTAGE_TEXT).includes(alert.body) &&
    data?.route === 'chat' &&
    data.agentId === row.agentId &&
    data.conversationId === undefined &&
    data.taskId === undefined;
  const watchdog = alert.purpose === 'watchdog-outage' || legacyWatchdog;
  if (watchdog) {
    if (!deps.admitWatchdog || !deps.isWatchdogEpisodeActive)
      return { status: 'skipped', reason: 'watchdog-policy-unavailable' };
    // A stale retry must not spend the owner's new daily quota.
    if (!(await deps.isWatchdogEpisodeActive(row.agentId, row.deliveryKey)))
      return { status: 'skipped', reason: 'watchdog-episode-closed' };
    const decision = await deps.admitWatchdog(row.deliveryKey, now);
    if (!decision.deliver) return { status: 'skipped', reason: decision.reason ?? 'watchdog-held' };
    // Recheck after policy I/O and before the final minute-boundary sleep gate.
    if (!(await deps.isWatchdogEpisodeActive(row.agentId, row.deliveryKey)))
      return { status: 'skipped', reason: 'watchdog-episode-closed' };
  }
  const healthCanary = alert.purpose === 'health-canary';
  if (healthCanary) {
    if (!deps.admitHealthCanary || typeof alert.healthCanaryDay !== 'string')
      return { status: 'skipped', reason: 'health-canary-policy-unavailable' };
    try {
      const decision = await deps.admitHealthCanary(row.deliveryKey, alert.healthCanaryDay, now);
      if (!decision?.deliver)
        return { status: 'skipped', reason: decision?.reason ?? 'health-canary-closed-or-expired' };
    } catch {
      // Policy failed before a provider submission, so the outbox can safely retry.
      return {
        status: 'failed',
        retryable: true,
        retryAt: retryAt(now, row.attempts),
        reason: 'health-canary-policy-read-failed',
      };
    }
  }
  const leaveTrip = alert.purpose === 'leave-by';
  // Earlier local previews wrote generic push rows. They have no grant-bound key.
  if (alert.purpose === undefined && alert.body === LEAVE_TRIP_PUSH_TEXT)
    return { status: 'skipped', reason: 'leave-trip-authority-unavailable' };
  let leaveTripExpiry: number | undefined;
  if (leaveTrip) {
    if (!deps.admitLeaveTrip)
      return { status: 'skipped', reason: 'leave-trip-authority-unavailable' };
    const { conversationId, messageId } = data ?? {};
    if (
      alert.category !== PULSE_REVIEW_CATEGORY ||
      alert.urgency !== 'ambient' ||
      data?.route !== 'chat' ||
      data.agentId !== row.agentId ||
      data.messageKind !== 'pulse-review' ||
      data.taskId !== undefined ||
      typeof conversationId !== 'string' ||
      !uuid(conversationId) ||
      typeof messageId !== 'string' ||
      !isSavedNotificationMessageId('pulse-review', messageId)
    )
      return { status: 'skipped', reason: 'leave-trip-destination-invalid' };
    try {
      const admission = await deps.admitLeaveTrip(
        row.agentId,
        row.deliveryKey,
        { conversationId, messageId },
        now,
      );
      if (!admission)
        return { status: 'skipped', reason: 'leave-trip-authority-changed-or-expired' };
      if (!admission.decision.deliver)
        return { status: 'skipped', reason: admission.decision.reason ?? 'leave-trip-held' };
      leaveTripExpiry = admission.expiresAt;
    } catch {
      return {
        status: 'failed',
        retryable: true,
        retryAt: retryAt(now, row.attempts),
        reason: 'leave-trip-authority-read-failed',
      };
    }
  }
  const privateNotice = watchdog || healthCanary;
  const answerReady = alert.purpose === 'answer-ready';
  const expiresAt = answerReady ? row.createdAt.getTime() + ANSWER_READY_TTL_MS : leaveTripExpiry;
  if (leaveTripExpiry !== undefined && Math.max(+now, Date.now()) >= leaveTripExpiry)
    return { status: 'skipped', reason: 'leave-trip-expired' };
  if (answerReady && expiresAt !== undefined && +now >= expiresAt)
    return { status: 'skipped', reason: 'answer-ready-expired' };
  let avoidProviderStorage = false;
  if (answerReady) {
    if (!deps.admitAnswerReady)
      return { status: 'skipped', reason: 'answer-ready-policy-unavailable' };
    const decision = await deps.admitAnswerReady(row.deliveryKey, now);
    if (!decision.deliver)
      return { status: 'skipped', reason: decision.reason ?? 'answer-ready-held' };
    avoidProviderStorage = decision.avoidProviderStorage === true;
  }
  const omitSnooze =
    alert.category === SNOOZABLE_COMMITMENT_CATEGORY &&
    (typeof data?.commitmentDueAt !== 'string' ||
      !commitmentCanSnoozeForOneHour(data.commitmentDueAt, now));
  const pushData = omitSnooze
    ? Object.fromEntries(
        Object.entries(data ?? {}).filter(([key]) => key !== 'commitmentSnoozeOperationId'),
      )
    : data;
  const hasPurposePolicy = privateNotice || answerReady;
  const ambient = alert.urgency === 'ambient' || hasPurposePolicy;
  const attemptsRemain = !answerReady || row.attempts < ANSWER_READY_MAX_ATTEMPTS;
  const dispatchTime = Math.max(now.getTime(), Date.now());
  // Keep any prior reservation. Only the sleep window needs a new read when
  // the purpose-specific admission finished in a different minute.
  if (ambient && (!hasPurposePolicy || !sameMinute(now.getTime(), dispatchTime))) {
    if (!deps.admitAmbientSleepWindow)
      return { status: 'skipped', reason: 'ambient-sleep-window-policy-unavailable' };
    try {
      const decision = await ambientSleepDecisionAtDispatch(
        deps.admitAmbientSleepWindow,
        row.agentId,
        now,
      );
      if (!decision.deliver)
        return { status: 'skipped', reason: decision.reason ?? 'sleep-window' };
      avoidProviderStorage ||= decision.avoidProviderStorage === true;
    } catch {
      return {
        status: 'failed',
        retryable: attemptsRemain,
        ...(attemptsRemain
          ? { retryAt: retryAt(new Date(Math.max(now.getTime(), Date.now())), row.attempts) }
          : {}),
        reason: 'ambient-sleep-window-policy-read-failed',
      };
    }
  }
  if (leaveTripExpiry !== undefined && Math.max(+now, Date.now()) >= leaveTripExpiry)
    return { status: 'skipped', reason: 'leave-trip-expired' };
  if (answerReady && expiresAt !== undefined && Math.max(+now, Date.now()) >= expiresAt)
    return { status: 'skipped', reason: 'answer-ready-expired' };
  if (typeof conflictCutoff === 'number' && Date.now() >= conflictCutoff)
    return { status: 'skipped', reason: 'calendar-conflict-expired' };
  try {
    const result = await deps.apns.send({
      ...(ambient ? { retryBeforeDispatch: false } : {}),
      token: device.token,
      environment: device.environment,
      // Older Calendar conflict rows may still carry the owner's name.
      title: privateNotice || conflictCutoff !== undefined ? 'Assistant' : alert.title,
      body: healthCanary
        ? HEALTH_CANARY_PUSH_TEXT
        : watchdog
          ? WATCHDOG_OUTAGE_PUSH_BODY
          : alert.body,
      category: privateNotice ? UPDATE_CATEGORY : omitSnooze ? COMMITMENT_CATEGORY : alert.category,
      // The outbox owns retries so each attempt uses a fresh policy decision.
      // A stored alert could reach a sleeping owner without another admission.
      // Zero also keeps conflict times out of the provider's expiry header.
      ...(avoidProviderStorage || privateNotice || conflictCutoff !== undefined
        ? { expiresAt: 0 }
        : expiresAt !== undefined
          ? { expiresAt }
          : {}),
      ...(privateNotice
        ? { data: privatePushRoute(row.agentId, healthCanary) }
        : pushData && typeof pushData === 'object'
          ? { data: pushData as Record<string, string> }
          : {}),
    });
    if (result.ok) return { status: 'delivered', providerMessageId: result.apnsId };
    if (result.unregistered) {
      await deps.devices.invalidate(device.token).catch((err) => {
        console.error('push: could not invalidate an unregistered token', err);
      });
    }
    const retryable =
      attemptsRemain && !result.unregistered && (result.status === 429 || result.status >= 500);
    return {
      status: 'failed',
      retryable,
      ...(retryable ? { retryAt: retryAt(now, row.attempts) } : {}),
      reason: result.unregistered ? 'device-unregistered' : 'provider-rejected',
      result: { status: result.status },
    };
  } catch (error) {
    return error instanceof AmbiguousApnsDeliveryError
      ? { status: 'unknown', reason: 'provider-outcome-unknown' }
      : {
          status: 'failed',
          retryable: attemptsRemain,
          ...(attemptsRemain ? { retryAt: retryAt(now, row.attempts) } : {}),
          reason: 'send-rejected',
        };
  }
}

export async function drainPushNotificationOutbox(
  deps: PushChannelDeps,
  now = new Date(),
): Promise<number> {
  if (!deps.apns?.configured()) return 0;
  const owner = await deps.owner();
  return drainNotificationOutbox(deps.notificationOutbox, {
    agentId: owner.id,
    adapter: 'push',
    now,
    loadTask: deps.loadTask,
    limit: 100,
    send: (row) => sendPushOutboxLeg(deps, row, new Date(Math.max(now.getTime(), Date.now()))),
  });
}

/**
 * Owner-notifier leg: push the same notice the dashboard leg posts, so an
 * owner away from the thread hears about failures, stalls, and proactive
 * nudges. Best-effort like every notifier leg — a push outage must never
 * swallow the dashboard copy (the fan-out in the composition root isolates
 * legs from one another anyway).
 */
export async function notifyOwnerByPush(
  deps: PushChannelDeps,
  input: {
    purpose?: OwnerNoticePurpose;
    urgency?: 'ambient' | 'interrupt';
    taskId?: string;
    conversationId?: string | null;
    pulseMailTarget?: PulseMailNotificationTarget;
    pulseCommitmentTarget?: PulseCommitmentNotificationTarget;
    savedMessageTarget?: SavedMessageNotificationTarget;
    savedCardTarget?: { agentId: string; cardId: string };
    callCheckinTarget?: { agentId: string; callId: string; checkinId: string; revision: number };
    shipmentTarget?: ShipmentNotificationTarget;
    text: string;
    deliveryKey?: string;
    applicationConfirmationNoticeFence?: import('@assistant/persistence').ApplicationConfirmationNoticeFence;
  },
): Promise<NotificationDeliveryResult> {
  if (!deps.apns?.configured()) return notificationLeg('push', 'skipped', 'not-configured');
  const watchdog = input.purpose === 'watchdog-outage';
  if (watchdog && (!input.deliveryKey || !isWatchdogOutageDeliveryKey(input.deliveryKey)))
    return notificationLeg('push', 'skipped', 'watchdog-destination-invalid');
  const healthCanary = input.purpose === 'health-canary';
  const healthCanaryDay = healthCanary ? healthCanaryDeliveryDay(input.deliveryKey ?? '') : null;
  if (healthCanary && !healthCanaryDay)
    return notificationLeg('push', 'skipped', 'health-canary-day-invalid');
  const privateNotice = watchdog || healthCanary;
  const answerReady = input.purpose === 'answer-ready';
  const leaveTrip = input.purpose === 'leave-by';
  if (
    leaveTrip &&
    (!uuid(input.conversationId) ||
      !input.savedMessageTarget ||
      input.taskId !== undefined ||
      input.urgency !== 'ambient' ||
      !input.deliveryKey?.startsWith('leave-by-push:'))
  )
    return notificationLeg('push', 'skipped', 'leave-trip-destination-invalid');
  const applicationReview = input.purpose === 'application-confirmation-review';
  if (applicationReview && !uuid(input.taskId))
    return notificationLeg('push', 'skipped', 'application-review-destination-invalid');
  const attentionTaskId =
    (input.purpose === 'task-attention' || applicationReview) && uuid(input.taskId)
      ? input.taskId
      : undefined;
  if (answerReady && (!uuid(input.conversationId) || !input.deliveryKey))
    return notificationLeg('push', 'skipped', 'answer-ready-destination-invalid');
  const agent = await deps.owner();
  const savedCard = input.savedCardTarget;
  const pulseMailTarget = input.pulseMailTarget;
  const callCheckin = input.callCheckinTarget;
  if (
    callCheckin &&
    (callCheckin.agentId !== agent.id ||
      !uuid(callCheckin.callId) ||
      !callCheckin.checkinId.trim() ||
      callCheckin.checkinId.length > 128 ||
      !Number.isSafeInteger(callCheckin.revision) ||
      callCheckin.revision < 1 ||
      input.purpose ||
      savedCard ||
      pulseMailTarget ||
      input.pulseCommitmentTarget ||
      input.shipmentTarget ||
      input.savedMessageTarget)
  )
    return notificationLeg('push', 'skipped', 'call-checkin-destination-invalid');
  if (
    savedCard &&
    (savedCard.agentId !== agent.id ||
      !uuid(savedCard.cardId) ||
      input.purpose ||
      pulseMailTarget ||
      input.pulseCommitmentTarget ||
      input.shipmentTarget ||
      input.savedMessageTarget)
  )
    return notificationLeg('push', 'skipped', 'saved-card-destination-invalid');
  const shipment = input.shipmentTarget;
  const shipmentData =
    shipment &&
    !pulseMailTarget &&
    !input.pulseCommitmentTarget &&
    !input.savedMessageTarget &&
    !input.purpose &&
    shipment.agentId === agent.id &&
    typeof input.conversationId === 'string' &&
    uuid(input.conversationId) &&
    uuid(shipment.messageId.replace(/^briefing:/, '')) &&
    /^delivery-today:gmail:[A-Za-z0-9_-]{1,180}$/.test(shipment.cardId)
      ? {
          shipmentMessageId: shipment.messageId,
          shipmentCardId: shipment.cardId,
          snoozeOperationId: shipmentOperationId(shipment, input.conversationId, 'snooze'),
          doneOperationId: shipmentOperationId(shipment, input.conversationId, 'done'),
        }
      : undefined;
  if (shipment && (input.pulseCommitmentTarget || input.savedMessageTarget || pulseMailTarget))
    return notificationLeg('push', 'skipped', 'shipment-destination-invalid');
  if (
    pulseMailTarget &&
    (input.purpose ||
      pulseMailTarget.agentId !== agent.id ||
      !uuid(input.conversationId) ||
      !uuid(pulseMailTarget.messageId))
  ) {
    return notificationLeg('push', 'skipped', 'pulse-mail-destination-invalid');
  }
  const commitment = input.pulseCommitmentTarget;
  if (
    commitment &&
    (input.savedMessageTarget ||
      pulseMailTarget ||
      input.purpose ||
      commitment.agentId !== agent.id ||
      !uuid(input.conversationId) ||
      !uuid(commitment.messageId) ||
      !uuid(commitment.commitmentId) ||
      !isCanonicalNotificationDueAt(commitment.dueAt))
  ) {
    return notificationLeg('push', 'skipped', 'commitment-destination-invalid');
  }
  const revision = commitment?.expectedUpdatedAt;
  const resolutionData =
    commitment && revision && isCanonicalNotificationDueAt(revision)
      ? {
          commitmentExpectedUpdatedAt: revision,
          commitmentOperationId: commitmentReminderOperationId(agent.id, {
            id: commitment.commitmentId,
            dueAt: commitment.dueAt,
            expectedUpdatedAt: revision,
          }),
        }
      : undefined;
  const snoozeOperationId =
    commitment &&
    revision &&
    resolutionData &&
    commitmentCanSnoozeForOneHour(commitment.dueAt, new Date())
      ? commitmentSnoozeOperationId(agent.id, {
          id: commitment.commitmentId,
          dueAt: commitment.dueAt,
          expectedUpdatedAt: revision,
        })
      : undefined;
  const savedMessage = input.savedMessageTarget;
  if (
    savedMessage &&
    ((input.purpose
      ? !(
          (answerReady && savedMessage.kind === 'answer-ready') ||
          (leaveTrip && savedMessage.kind === 'pulse-review')
        )
      : savedMessage.kind === 'answer-ready') ||
      pulseMailTarget ||
      savedMessage.agentId !== agent.id ||
      (savedMessage.conversationId !== input.conversationId &&
        !(savedMessage.kind === 'topic-watch' && input.conversationId == null)) ||
      !uuid(savedMessage.conversationId) ||
      !isSavedNotificationMessageKind(savedMessage.kind) ||
      !isSavedNotificationMessageId(savedMessage.kind, savedMessage.messageId))
  ) {
    return notificationLeg('push', 'skipped', 'saved-message-destination-invalid');
  }
  const conflict = savedMessage?.calendarConflict;
  if (
    savedMessage &&
    conflict &&
    (savedMessage.kind !== 'pulse-review' ||
      savedMessage.invoiceSnoozeCardId ||
      savedMessage.reminderOccurrenceActions ||
      input.purpose ||
      input.urgency !== 'ambient' ||
      !/^calendar-conflict:[a-f0-9]{64}$/u.test(conflict.cardId) ||
      savedMessage.messageId !== pulseNoticeMessageId(agent.id, conflict.cardId) ||
      !Number.isSafeInteger(conflict.cutoffAt) ||
      conflict.cutoffAt <= Date.now())
  )
    return notificationLeg('push', 'skipped', 'calendar-conflict-target-invalid-or-expired');
  const invoiceSnoozeCardId = savedMessage?.invoiceSnoozeCardId;
  const invoiceActions =
    savedMessage?.kind === 'pulse-review' &&
    !savedMessage.reminderOccurrenceActions &&
    !input.purpose &&
    uuid(agent.id) &&
    typeof invoiceSnoozeCardId === 'string' &&
    billNoticeCardId.safeParse(invoiceSnoozeCardId).success &&
    savedMessage.messageId === pulseNoticeMessageId(agent.id, invoiceSnoozeCardId)
      ? {
          invoiceSnoozeCardId,
          invoiceSnoozeOperationId: uuidNotificationOperation(
            'invoice-snooze',
            agent.id,
            savedMessage.conversationId,
            savedMessage.messageId,
            invoiceSnoozeCardId,
          ),
        }
      : undefined;
  const reminderActions =
    savedMessage?.kind === 'reminder' && savedMessage.reminderOccurrenceActions
      ? {
          ...(savedMessage.reminderOccurrenceActions === true
            ? { reminderSnoozeOperationId: reminderOccurrenceOperation(savedMessage, 'snooze') }
            : {}),
          reminderDoneOperationId: reminderOccurrenceOperation(savedMessage, 'done'),
        }
      : undefined;
  const reminderCategory = reminderActions
    ? savedMessage?.reminderOccurrenceActions === 'done-only'
      ? REMINDER_FOLLOW_UP_CATEGORY
      : REMINDER_OCCURRENCE_CATEGORY
    : undefined;
  const conversationId = savedMessage?.conversationId ?? input.conversationId;
  const resolutionVersion = pulseMailTarget?.resolutionVersion;
  if (
    resolutionVersion !== undefined &&
    !pulseMailResolutionTarget.safeParse({
      agentId: agent.id,
      conversationId: input.conversationId,
      messageId: pulseMailTarget?.messageId,
      expectedVersion: resolutionVersion,
    }).success
  )
    return notificationLeg('push', 'skipped', 'pulse-mail-resolution-invalid');
  return deliver(
    deps,
    agent.id,
    input.deliveryKey ??
      notificationDeliveryKey(
        'push-owner-notice',
        input.taskId ?? agent.id,
        input.conversationId ?? 'no-conversation',
        input.text,
      ),
    {
      title: answerReady || leaveTrip || privateNotice || conflict ? 'Assistant' : agent.name,
      body: healthCanary
        ? HEALTH_CANARY_PUSH_TEXT
        : watchdog
          ? WATCHDOG_OUTAGE_PUSH_BODY
          : answerReady
            ? 'Your reply is ready.'
            : plain(shipmentData ? `Delivery today. ${input.text}` : input.text),
      ...(healthCanaryDay ? { purpose: 'health-canary' as const, healthCanaryDay } : {}),
      ...(conflict ? { calendarConflictCutoffAt: conflict.cutoffAt } : {}),
      ...(watchdog ? { purpose: 'watchdog-outage' as const } : {}),
      ...(input.urgency === 'ambient' ? { urgency: 'ambient' as const } : {}),
      ...(answerReady ? { purpose: 'answer-ready' as const } : {}),
      ...(leaveTrip ? { purpose: 'leave-by' as const } : {}),
      category: shipmentData
        ? SHIPMENT_CATEGORY
        : snoozeOperationId
          ? SNOOZABLE_COMMITMENT_CATEGORY
          : resolutionData
            ? COMMITMENT_CATEGORY
            : resolutionVersion !== undefined
              ? PULSE_MAIL_RESOLUTION_CATEGORY
              : (reminderCategory ??
                (invoiceActions
                  ? INVOICE_SNOOZE_CATEGORY
                  : savedMessage?.kind === 'pulse-review'
                    ? PULSE_REVIEW_CATEGORY
                    : UPDATE_CATEGORY)),
      data: {
        ...(savedCard
          ? { route: 'cards', agentId: agent.id, savedCardId: savedCard.cardId }
          : callCheckin
            ? {
                route: 'activity',
                agentId: agent.id,
                callId: callCheckin.callId,
                checkinId: callCheckin.checkinId,
                checkinRevision: String(callCheckin.revision),
              }
            : attentionTaskId
              ? { route: 'activity', agentId: agent.id, activityTaskId: attentionTaskId }
              : privatePushRoute(agent.id, healthCanary)),
        ...shipmentData,
        ...reminderActions,
        ...invoiceActions,
        ...(!privateNotice && uuid(conversationId)
          ? { conversationId: conversationId as string }
          : {}),
        ...(pulseMailTarget ? { messageId: pulseMailTarget.messageId } : {}),
        ...(commitment
          ? {
              commitmentMessageId: commitment.messageId,
              commitmentId: commitment.commitmentId,
              commitmentDueAt: commitment.dueAt,
              ...resolutionData,
              ...(snoozeOperationId ? { commitmentSnoozeOperationId: snoozeOperationId } : {}),
            }
          : {}),
        ...(savedMessage
          ? { messageId: savedMessage.messageId, messageKind: savedMessage.kind }
          : {}),
        ...(resolutionVersion !== undefined
          ? { mailResolutionVersion: String(resolutionVersion) }
          : {}),
        ...(!privateNotice && !answerReady && uuid(input.taskId)
          ? { taskId: input.taskId as string }
          : {}),
      },
    },
    input.applicationConfirmationNoticeFence,
  );
}

/** Approval park ping: one tap lands the owner on the Approvals sheet. */
export async function notifyApprovalsByPush(
  deps: PushChannelDeps,
  approvals: ReadonlyArray<{
    taskId: string;
    approvalId?: string;
    shortCode: string;
    summary: string;
    deliveryKey?: string;
  }>,
): Promise<NotificationDeliveryResult> {
  if (approvals.length === 0) return notificationLeg('push', 'skipped', 'empty-batch');
  if (!deps.apns?.configured()) return notificationLeg('push', 'skipped', 'not-configured');
  const agent = await deps.owner();
  const single = approvals.length === 1 ? approvals[0] : undefined;
  // A batch opens the queue. A single known request can open its existing review.
  const approvalId = single?.approvalId;
  const deliveryKey =
    approvals.length === 1 && approvals[0]?.deliveryKey
      ? approvals[0].deliveryKey
      : notificationDeliveryKey(
          'push-approval-batch',
          ...approvals.map((approval) => `${approval.taskId}:${approval.shortCode}`).sort(),
        );
  return deliver(deps, agent.id, deliveryKey, {
    title: agent.name,
    body:
      single !== undefined
        ? `Needs your approval: ${plain(single.summary, 160)}`
        : `${approvals.length} things need your approval`,
    category: APPROVAL_REVIEW_CATEGORY,
    data: {
      route: 'approvals',
      agentId: agent.id,
      ...(approvalId && uuid(approvalId) ? { reviewApprovalId: approvalId } : {}),
    },
  });
}

function shipmentOperationId(
  shipment: ShipmentNotificationTarget,
  conversationId: string,
  decision: 'snooze' | 'done',
): string {
  return uuidNotificationOperation(
    'shipment-action',
    shipment.agentId,
    conversationId,
    shipment.messageId,
    shipment.cardId,
    decision,
  );
}

function uuidNotificationOperation(namespace: string, ...identity: string[]): string {
  const digest = notificationDeliveryKey(namespace, ...identity).slice(namespace.length + 1);
  // An application-defined UUID v8 retains a stable identity across outbox retries.
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Destinations are identifiers, never paths or URLs supplied by notice text. */
function uuid(value: string | null | undefined): boolean {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}
