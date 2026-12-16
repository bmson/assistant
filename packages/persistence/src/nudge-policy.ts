import { createHash } from 'node:crypto';
import {
  isWatchdogOutageDeliveryKey,
  notificationDeliveryKey,
  type SavedMessageNotificationTarget,
} from './notification-delivery.js';
import type { SleepDeliveryOptions, SleepWindow } from './settings.js';

/**
 * The nudge policy's storage-free half: the decision types and the owner-local
 * clock arithmetic both adapters share, so quiet hours and the ambient daily
 * cap mean exactly the same thing on PostgreSQL and Firestore. See
 * `evaluateOutOfBandPing` in core for the policy itself.
 */

export function stableNudgePingId(agentId: string, channel: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([agentId, channel]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export type PingUrgency = 'ambient' | 'interrupt';
export type PingSuppression = 'quiet-hours' | 'sleep-window' | 'daily-cap';

export interface PingDecision {
  deliver: boolean;
  reason?: PingSuppression;
  /** Send-time only. Do not queue an offline push across a protected sleep boundary. */
  avoidProviderStorage?: true;
}

export interface PulsePingOrigin {
  momentId: string;
  deliveryKey: string;
}

export function matchesPulsePingOrigin(
  origin: PulsePingOrigin,
  moment: { id: string; agentId: string; momentKey: string },
  agentId: string,
): boolean {
  return (
    moment.agentId === agentId &&
    moment.id === origin.momentId &&
    typeof moment.momentKey === 'string' &&
    Boolean(moment.momentKey.trim()) &&
    origin.deliveryKey === notificationDeliveryKey('pulse-notice', moment.momentKey)
  );
}

export interface OutOfBandPingInput {
  urgency: PingUrgency;
  channel?: string;
  pulseOrigin?: PulsePingOrigin;
  reminderOrigin?: SavedMessageNotificationTarget & { taskId: string };
  watchdogDeliveryKey?: string;
  now?: Date;
  /** A send-time recheck on an already-admitted ambient outbox entry. */
  sleepWindowOnly?: boolean;
}

/**
 * Decide whether an out-of-band (SMS/push) ping may interrupt the owner, and
 * record the evaluation in the ping ledger, delivered or not. Ambient
 * evaluations for one owner-local day are serialized, so concurrent producers
 * cannot all spend the last slot of the daily cap.
 */
export interface NudgePolicyRepository {
  readonly kind: 'nudge-policy-repository';
  /** An opaque push outbox key must still identify this installation's open outage. */
  isWatchdogEpisodeActive(agentId: string, outboxKey: string): Promise<boolean>;
  evaluate(
    agent: { id: string; timezone: string },
    input: OutOfBandPingInput,
  ): Promise<PingDecision>;
}

/** Wall-clock minutes after midnight in the zone, for the quiet-hours window. */
export function ownerLocalMinutes(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}

/** The zone's offset from UTC at a given instant, in milliseconds. */
function tzOffsetMs(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asIfUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second'),
  );
  return asIfUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** Civil day for one owner, independent of the worker's zone. */
export function ownerLocalDay(timeZone: string, now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** The UTC instant of the owner's local midnight at `now` (DST-refined once). */
export function ownerLocalMidnightUtc(timeZone: string, now: Date): Date {
  const [year = 1970, month = 1, day = 1] = ownerLocalDay(timeZone, now).split('-').map(Number);
  const midnightAsIfUtc = Date.UTC(year, month - 1, day);
  const guess = midnightAsIfUtc - tzOffsetMs(timeZone, new Date(midnightAsIfUtc));
  return new Date(midnightAsIfUtc - tzOffsetMs(timeZone, new Date(guess)));
}

export const watchdogEpisodeCursor = 'scheduler-watchdog-episode-v1';

export function matchesActiveWatchdogEpisode(
  raw: unknown,
  scope: string,
  agentId: string,
  outboxKey: string,
): boolean {
  if (typeof raw !== 'string' || raw.length > 400) return false;
  try {
    const cursor = JSON.parse(raw);
    const episode = cursor?.episode;
    return (
      cursor?.scope === scope &&
      cursor.owner === agentId &&
      (episode?.reason === 'sweep' || episode?.reason === 'briefing') &&
      typeof episode.key === 'string' &&
      isWatchdogOutageDeliveryKey(episode.key) &&
      notificationDeliveryKey('outbox', agentId, episode.key) === outboxKey
    );
  } catch {
    return false;
  }
}

/** All devices share a reservation for the episode within one owner-local day. */
export function watchdogOutageNudgeChannel(
  deliveryKey: string,
  timeZone: string,
  now: Date,
): string {
  return notificationDeliveryKey(
    'watchdog-outage',
    deliveryKey,
    ownerLocalMidnightUtc(timeZone, now).toISOString(),
  );
}

/** The push outbox retains only the opaque delivery key. */
export function watchdogHoldOutboxKey(
  input: OutOfBandPingInput,
  timeZone: string,
  now: Date,
): string | null {
  const key = input.watchdogDeliveryKey;
  return key &&
    /^outbox:[a-f0-9]{64}$/.test(key) &&
    input.channel === watchdogOutageNudgeChannel(key, timeZone, now)
    ? key
    : null;
}

export function matchesWatchdogHold(
  moment: { kind: string; momentKey: string },
  agentId: string,
  outboxKey: string,
): boolean {
  return (
    moment.kind === 'watchdog-outage' &&
    isWatchdogOutageDeliveryKey(moment.momentKey) &&
    notificationDeliveryKey('outbox', agentId, moment.momentKey) === outboxKey
  );
}

export const watchdogHoldMomentReadLimit = 100;

export function insideQuietHours(
  prefs: { quietStartMin: number | null; quietEndMin: number | null },
  minutes: number,
): boolean {
  const { quietStartMin: start, quietEndMin: end } = prefs;
  // An unset or zero-width window is off, not "quiet forever".
  if (start == null || end == null || start === end) return false;
  // A start after the end is an overnight window (22:00 → 07:00).
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export const WIND_DOWN_MINUTES = 30;

/** Only for an allowed ambient dispatch, using preferences read by this check. */
export function allowedAmbientDispatch(
  prefs: Partial<SleepWindow> | null | undefined,
): PingDecision {
  const start = prefs?.sleepStartMin;
  const end = prefs?.sleepEndMin;
  return start != null &&
    end != null &&
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start < 1440 &&
    end >= 0 &&
    start > end
    ? { deliver: true, avoidProviderStorage: true }
    : { deliver: true };
}

/** An owner-confirmed overnight window in the owner's configured timezone. */
export function insideSleepWindow(
  prefs: (Partial<SleepWindow> & SleepDeliveryOptions) | null,
  minutes: number,
): boolean {
  const start = prefs?.sleepStartMin;
  const end = prefs?.sleepEndMin;
  if (start == null || end == null || start <= end) return false;
  if (minutes >= start || minutes < end) return true;
  const minutesUntilStart = (start - minutes + 1440) % 1440;
  return prefs?.windDownEnabled === true && minutesUntilStart <= WIND_DOWN_MINUTES;
}

/** For dispatch decisions, a wall-clock minute alone cannot identify a repeated hour. */
export function insideSleepWindowAt(
  prefs: (Partial<SleepWindow> & SleepDeliveryOptions) | null,
  minutes: number,
  timeZone: string,
  now: Date,
): boolean {
  if (insideSleepWindow(prefs, minutes)) return true;
  const start = prefs?.sleepStartMin;
  const end = prefs?.sleepEndMin;
  if (start == null || end == null || start <= end) return false;

  // A repeated civil boundary denotes two instants. Keep the hold continuous
  // from the first start (or wind-down) through the last cutoff.
  const dayMs = 86_400_000;
  const earlierOffset = tzOffsetMs(timeZone, new Date(+now - dayMs));
  const laterOffset = tzOffsetMs(timeZone, new Date(+now + dayMs));
  if (earlierOffset <= laterOffset) return false;

  const offset = tzOffsetMs(timeZone, now);
  const minuteMs = 60_000;
  const currentMinute = Math.floor(+now / minuteMs) * minuteMs;
  const startOfHold =
    prefs?.windDownEnabled === true ? (start - WIND_DOWN_MINUTES + 1440) % 1440 : start;
  return [startOfHold, end].some((boundary) => {
    const boundaryAtCurrentOffset = currentMinute + (boundary - minutes) * minuteMs;
    const first = boundaryAtCurrentOffset + offset - earlierOffset;
    const last = boundaryAtCurrentOffset + offset - laterOffset;
    return (
      first <= +now &&
      +now < last &&
      tzOffsetMs(timeZone, new Date(first)) === earlierOffset &&
      tzOffsetMs(timeZone, new Date(last)) === laterOffset
    );
  });
}

export function isPingSuppression(value: unknown): value is PingSuppression {
  return value === 'quiet-hours' || value === 'sleep-window' || value === 'daily-cap';
}
