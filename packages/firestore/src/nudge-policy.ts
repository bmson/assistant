import { randomUUID } from 'node:crypto';
import {
  allowedAmbientDispatch,
  curiosityNudgePingId,
  insideQuietHours,
  insideSleepWindowAt,
  isPingSuppression,
  matchesActiveWatchdogEpisode,
  matchesPulsePingOrigin,
  matchesWatchdogHold,
  type NudgePolicyRepository,
  type OutOfBandPingInput,
  ownerLocalMidnightUtc,
  ownerLocalMinutes,
  type PingDecision,
  pulseDeliveryWindowStart,
  type Records,
  stableNudgePingId,
  watchdogEpisodeCursor,
  watchdogHoldMomentReadLimit,
  watchdogHoldOutboxKey,
} from '@assistant/persistence';
import { isEmulatorClosedTransaction } from './emulator-transaction.js';
import { readReminderPingReceipt } from './reminder-cost-publications.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export type FirestoreProactivePing = Records['proactivePings'] & {
  reminderReceiptId?: string | null;
};

function optionalMinutes(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value)) throw new Error('Notification preferences are malformed');
  return value as number;
}

/**
 * The nudge policy over `notificationPrefs` and the `proactivePings` ledger.
 * Ambient evaluations read and rewrite one per-owner coordination document, so
 * concurrent producers serialize exactly as PostgreSQL's advisory lock makes
 * them: each counts the ledger only after the previous slot is committed.
 */
export class FirestoreNudgePolicyRepository implements NudgePolicyRepository {
  readonly kind = 'nudge-policy-repository' as const;

  constructor(
    readonly store: InstallationStore,
    readonly configuredAgentId: string,
  ) {}

  async isWatchdogEpisodeActive(agentId: string, outboxKey: string): Promise<boolean> {
    if (!agentId || agentId !== this.configuredAgentId) return false;
    const row = await this.store.doc('maintenanceCursors', watchdogEpisodeCursor).get();
    return matchesActiveWatchdogEpisode(
      row.get('cursor'),
      `firestore:${this.store.installationId}`,
      agentId,
      outboxKey,
    );
  }

  async evaluate(
    agent: { id: string; timezone: string },
    opts: OutOfBandPingInput,
  ): Promise<PingDecision> {
    if (!agent.id || agent.id !== this.configuredAgentId)
      throw new Error('Nudge policy requires the configured agent');
    const now = opts.now ?? this.store.now();
    if (!Number.isFinite(now.getTime())) throw new Error('Invalid nudge policy time');
    const channel = opts.channel ?? 'out-of-band';
    const answerReady = channel.startsWith('answer-ready:');
    const watchdog = channel.startsWith('watchdog-outage:');
    const recheck =
      answerReady ||
      watchdog ||
      channel.startsWith('health-canary:') ||
      channel.startsWith('leave-by:');
    const stable = recheck || channel.startsWith('curiosity-nudge:');
    const id = recheck
      ? stableNudgePingId(agent.id, channel)
      : stable
        ? curiosityNudgePingId(agent.id, channel)
        : randomUUID();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.store.db.runTransaction(async (tx) => {
          const owner = await tx.get(this.store.doc('agents', agent.id));
          if (!owner.exists || owner.get('id') !== agent.id || owner.id !== documentKey(agent.id))
            throw new Error('Nudge policy requires the configured agent');
          let decision: PingDecision = { deliver: true };
          let midnight: Date | null = null;
          if (opts.urgency === 'ambient') {
            midnight = ownerLocalMidnightUtc(agent.timezone, now);
            // Read before any ledger count so a concurrent ambient evaluation
            // for this owner contends here and reruns against the committed slot.
            await tx.get(this.store.doc('coordination', `ambient-pings:${agent.id}`));
            const prefsSnapshot = await tx.get(this.store.doc('notificationPrefs', agent.id));
            const row = prefsSnapshot.exists
              ? decodeRecord<Records['notificationPrefs']>(prefsSnapshot.data())
              : null;
            if (row && row.agentId !== agent.id)
              throw new Error('Notification preferences belong to another agent');
            const prefs = row
              ? {
                  quietStartMin: optionalMinutes(row.quietStartMin),
                  quietEndMin: optionalMinutes(row.quietEndMin),
                  sleepStartMin: optionalMinutes(row.sleepStartMin),
                  sleepEndMin: optionalMinutes(row.sleepEndMin),
                  windDownEnabled: row.windDownEnabled === true,
                  ambientDailyCap: optionalMinutes(row.ambientDailyCap),
                }
              : null;
            const minutes = ownerLocalMinutes(agent.timezone, now);
            const sleepHeld = insideSleepWindowAt(prefs ?? null, minutes, agent.timezone, now);
            if (opts.sleepWindowOnly || answerReady) decision = allowedAmbientDispatch(prefs);
            if (opts.sleepWindowOnly)
              return sleepHeld ? { deliver: false, reason: 'sleep-window' } : decision;
            if (sleepHeld) {
              decision = { deliver: false, reason: 'sleep-window' };
            } else if (prefs && insideQuietHours(prefs, minutes)) {
              decision = { deliver: false, reason: 'quiet-hours' };
            }
            let reserved = false;
            if (stable) {
              const prior = await tx.get(this.store.doc('proactivePings', id));
              if (prior.exists) {
                const row = decodeRecord<Records['proactivePings']>(prior.data());
                if (row.agentId !== agent.id || row.channel !== channel)
                  throw new Error('Nudge reservation ownership mismatch');
                if (recheck && row.delivered) reserved = true;
                else if (row.delivered && sleepHeld) return decision;
                else
                  return {
                    deliver: row.delivered,
                    ...(!row.delivered && isPingSuppression(row.reason)
                      ? { reason: row.reason }
                      : {}),
                  };
              }
            }
            if (reserved && answerReady) {
              return decision.deliver && prefs?.ambientDailyCap === 0
                ? { deliver: false, reason: 'daily-cap' }
                : decision;
            }
            if (decision.deliver && prefs?.ambientDailyCap != null) {
              const cap = prefs.ambientDailyCap;
              // Counting stops at the cap: only "reached or not" matters here.
              const limit = cap + Number(reserved);
              const used =
                limit <= 0
                  ? 0
                  : (
                      await tx.get(
                        this.store
                          .collection('proactivePings')
                          .where('agentId', '==', agent.id)
                          .where('urgency', '==', 'ambient')
                          .where('delivered', '==', true)
                          .where('createdAt', '>=', midnight)
                          .limit(limit)
                          .count(),
                      )
                    ).data().count;
              if (used + Number(!reserved) > cap)
                decision = { deliver: false, reason: 'daily-cap' };
            }
            if (reserved) return decision;
          }

          const origin = opts.pulseOrigin;
          let pulseMomentId: string | undefined;
          if (!decision.deliver && decision.reason && origin?.momentId) {
            const claim = await tx.get(this.store.doc('proactiveMoments', origin.momentId));
            if (claim.exists && claim.id === documentKey(origin.momentId)) {
              const moment = decodeRecord<Records['proactiveMoments']>(claim.data());
              if (matchesPulsePingOrigin(origin, moment, agent.id)) pulseMomentId = moment.id;
            }
          }

          if (!decision.deliver && decision.reason && !pulseMomentId) {
            const key = watchdogHoldOutboxKey(opts, agent.timezone, now);
            if (key) {
              const candidates = await tx.get(
                this.store
                  .collection('proactiveMoments')
                  .where('agentId', '==', agent.id)
                  .where('deliveredAt', '>=', pulseDeliveryWindowStart(now))
                  .where('deliveredAt', '<=', now)
                  .limit(watchdogHoldMomentReadLimit + 1),
              );
              if (candidates.size <= watchdogHoldMomentReadLimit) {
                const matches = candidates.docs.flatMap((claim) => {
                  const moment = decodeRecord<Records['proactiveMoments']>(claim.data());
                  return typeof moment.id === 'string' &&
                    claim.id === documentKey(moment.id) &&
                    matchesWatchdogHold(moment, agent.id, key)
                    ? [moment.id]
                    : [];
                });
                if (matches.length === 1) [pulseMomentId] = matches;
              }
            }
          }

          const reminderReceiptId =
            !decision.deliver && decision.reason && !pulseMomentId && opts.reminderOrigin
              ? await readReminderPingReceipt(tx, this.store, agent.id, opts.reminderOrigin)
              : null;

          // All reads precede writes; the callback has no external side effects.
          if (midnight)
            tx.set(this.store.doc('coordination', `ambient-pings:${agent.id}`), {
              agentId: agent.id,
              dayStart: midnight,
              lastPingId: id,
              updatedAt: now,
            });
          tx.create(
            this.store.doc('proactivePings', id),
            encodeRecord({
              id,
              agentId: agent.id,
              urgency: opts.urgency,
              channel,
              delivered: decision.deliver,
              reason: decision.reason ?? null,
              ...(pulseMomentId ? { pulseMomentId } : {}),
              ...(reminderReceiptId ? { reminderReceiptId } : {}),
              // The evaluation's own clock, as in PostgreSQL: a caller pinning
              // `now` lands its row inside the day it judged.
              createdAt: now,
            }),
          );
          return decision;
        });
      } catch (error) {
        if (!isEmulatorClosedTransaction(error) || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  }
}
