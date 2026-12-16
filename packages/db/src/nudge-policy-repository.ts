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
  ownerLocalMidnightUtc,
  ownerLocalMinutes,
  type PingDecision,
  pulseDeliveryWindowStart,
  type ReadPulsePhoneHoldClaims,
  stableNudgePingId,
  watchdogEpisodeCursor,
  watchdogHoldMomentReadLimit,
  watchdogHoldOutboxKey,
} from '@assistant/persistence';
import { and, count, eq, gte, lt, lte, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { postgresCuriosityPublications } from './pulse-deliveries.js';
import {
  maintenanceCursors,
  notificationPrefs,
  proactiveMoments,
  proactivePings,
} from './schema.js';

/** The nudge-policy evaluation core has always issued, behind the port. */
export function createPostgresNudgePolicyRepository(db: Db): NudgePolicyRepository {
  return {
    kind: 'nudge-policy-repository',
    async isWatchdogEpisodeActive(agentId, outboxKey) {
      const [row] = await db
        .select({ cursor: maintenanceCursors.cursor })
        .from(maintenanceCursors)
        .where(eq(maintenanceCursors.name, watchdogEpisodeCursor));
      return matchesActiveWatchdogEpisode(row?.cursor, 'postgres', agentId, outboxKey);
    },
    evaluate(agent, opts) {
      const now = opts.now ?? new Date();
      const channel = opts.channel ?? 'out-of-band';
      const answerReady = channel.startsWith('answer-ready:');
      const watchdog = channel.startsWith('watchdog-outage:');
      const recheck =
        answerReady ||
        watchdog ||
        channel.startsWith('health-canary:') ||
        channel.startsWith('leave-by:');
      const id = recheck
        ? stableNudgePingId(agent.id, channel)
        : channel.startsWith('curiosity-nudge:')
          ? curiosityNudgePingId(agent.id, channel)
          : undefined;
      return db.transaction(async (tx) => {
        let decision: PingDecision = { deliver: true };
        if (opts.urgency === 'ambient') {
          // A daily cap is a quota, not an eventual-consistency hint. Concurrent
          // watch, briefing, and arrival workers used to count the same N rows and
          // all send N+1; the transaction-scoped per-owner/day lock reserves the
          // ledger slot before any caller starts its notifier fan-out.
          const midnight = ownerLocalMidnightUtc(agent.timezone, now);
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`assistant:ambient-ping:${agent.id}:${midnight.toISOString()}`}))`,
          );
          // A retry can cross midnight. Serialize the same answer identity
          // independently of the day used for the ambient quota.
          if (recheck) {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${id}))`);
          }
          const [prefs] = await tx
            .select()
            .from(notificationPrefs)
            .where(eq(notificationPrefs.agentId, agent.id))
            .limit(1);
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
          if (id) {
            const [prior] = await tx
              .select()
              .from(proactivePings)
              .where(eq(proactivePings.id, id))
              .limit(1);
            if (prior) {
              if (prior.agentId !== agent.id || prior.channel !== channel)
                throw new Error('Nudge reservation ownership mismatch');
              if (recheck && prior.delivered) reserved = true;
              else if (prior.delivered && sleepHeld) return decision;
              else
                return {
                  deliver: prior.delivered,
                  ...(!prior.delivered && isPingSuppression(prior.reason)
                    ? { reason: prior.reason }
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
            const [used] = await tx
              .select({ value: count() })
              .from(proactivePings)
              .where(
                and(
                  eq(proactivePings.agentId, agent.id),
                  eq(proactivePings.urgency, 'ambient'),
                  eq(proactivePings.delivered, true),
                  gte(proactivePings.createdAt, midnight),
                ),
              );
            if (Number(used?.value ?? 0) + Number(!reserved) > prefs.ambientDailyCap) {
              decision = { deliver: false, reason: 'daily-cap' };
            }
          }
          if (reserved) return decision;
        }

        const origin = opts.pulseOrigin;
        let pulseMomentId: string | undefined;
        if (
          !decision.deliver &&
          decision.reason &&
          origin &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(origin.momentId)
        ) {
          const [moment] = await tx
            .select({
              id: proactiveMoments.id,
              agentId: proactiveMoments.agentId,
              momentKey: proactiveMoments.momentKey,
            })
            .from(proactiveMoments)
            .where(
              and(eq(proactiveMoments.agentId, agent.id), eq(proactiveMoments.id, origin.momentId)),
            )
            .for('key share');
          if (moment && matchesPulsePingOrigin(origin, moment, agent.id)) pulseMomentId = moment.id;
        }
        if (!decision.deliver && decision.reason && !pulseMomentId) {
          const key = watchdogHoldOutboxKey(opts, agent.timezone, now);
          if (key) {
            const candidates = await tx
              .select({
                id: proactiveMoments.id,
                kind: proactiveMoments.kind,
                momentKey: proactiveMoments.momentKey,
              })
              .from(proactiveMoments)
              .where(
                and(
                  eq(proactiveMoments.agentId, agent.id),
                  eq(proactiveMoments.kind, 'watchdog-outage'),
                  gte(proactiveMoments.deliveredAt, pulseDeliveryWindowStart(now)),
                  lte(proactiveMoments.deliveredAt, now),
                ),
              )
              .limit(watchdogHoldMomentReadLimit + 1)
              .for('key share');
            if (candidates.length <= watchdogHoldMomentReadLimit)
              pulseMomentId = candidates.find((row) => matchesWatchdogHold(row, agent.id, key))?.id;
          }
        }
        await tx.insert(proactivePings).values({
          ...(id ? { id } : {}),
          agentId: agent.id,
          urgency: opts.urgency,
          channel,
          delivered: decision.deliver,
          reason: decision.reason ?? null,
          ...(pulseMomentId ? { pulseMomentId } : {}),
          // The evaluation's own clock, not insert time: a caller pinning `now`
          // (tests, a replayed sweep) must land its row inside the day it judged.
          createdAt: now,
        });
        return decision;
      });
    },
  };
}

export function postgresPulsePhoneHoldClaims(db: Db): ReadPulsePhoneHoldClaims {
  return ({ agentId, since, until, limit }) =>
    db.transaction(
      async (tx) => {
        const rows = await tx
          .select({
            id: proactivePings.id,
            channel: proactivePings.channel,
            createdAt: proactivePings.createdAt,
            reason: proactivePings.reason,
            moment: { momentKey: proactiveMoments.momentKey, kind: proactiveMoments.kind },
          })
          .from(proactivePings)
          .leftJoin(
            proactiveMoments,
            and(
              eq(proactiveMoments.id, proactivePings.pulseMomentId),
              eq(proactiveMoments.agentId, proactivePings.agentId),
            ),
          )
          .where(
            and(
              eq(proactivePings.agentId, agentId),
              eq(proactivePings.delivered, false),
              gte(proactivePings.createdAt, since),
              lt(proactivePings.createdAt, until),
            ),
          )
          .limit(limit);
        const curiosity =
          rows.length < limit && rows.some(({ channel }) => channel.startsWith('curiosity-nudge:'))
            ? await postgresCuriosityPublications(tx, agentId, since, until)
            : [];
        const byPolicy = new Map(
          curiosity.map(({ policyId, momentKey, kind }) => [policyId, { momentKey, kind }]),
        );
        return rows.map(({ channel, ...row }) => ({
          ...row,
          moment:
            row.moment ??
            (channel.startsWith('curiosity-nudge:') &&
            curiosityNudgePingId(agentId, channel) === row.id
              ? (byPolicy.get(row.id) ?? null)
              : null),
        }));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
