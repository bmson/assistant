import { randomUUID } from 'node:crypto';
import {
  admittedBillEmailEvidence,
  awarenessTaskSchedule,
  calendarConflictInterruptIsDue,
  commitmentDueMomentKey,
  commitmentInterruptIsCurrent,
  currentAwarenessSchedule,
  currentCalendarDigestInterrupt,
  currentPulseCalendarConflict,
  emailIngestReadable,
  handledRecoveryMail,
  isLeaveTripOccurrence,
  isPulseKindDisabled,
  isPulseRatingCard,
  leaveTripAdmissionCurrent,
  leaveTripMomentPrefix,
  leaveTripPhonePublicationWitness,
  leaveTripSupersedesFixedLead,
  PULSE_TRIP_PROPOSAL_HISTORY_LIMIT,
  type PulseRenewalRecheck,
  type PulseRepository,
  practiceChangeFromMail,
  prepareRenewalDigestNotice,
  publishedLeaveTrip,
  publishedPulseNoticeId,
  pulseBillDueThrough,
  pulseDailyCap,
  pulseMailResolutionPart,
  RENEWAL_LEDGER_LIMIT,
  type ReadPulseDeliveryClaims,
  tripPackMayPublish,
  tripPackMomentKey,
  validatePulseNotice,
} from '@assistant/persistence';
import { and, count, eq, gte, inArray, isNull, like, lt, sql } from 'drizzle-orm';
import { readPostgresEmailBillStatus } from './bill-email-evidence.js';
import type { Db } from './client.js';
import {
  readLockedPostgresCalendarDigest,
  readLockedPostgresHouseholdCalendar,
} from './google-calendar-connection-repository.js';
import { postgresLeaveTripAuthority, readPostgresLeaveTrip } from './leave-trips.js';
import { postgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  agents,
  commitmentDigestMentions,
  commitments,
  conversations,
  emailBookingOccurrences,
  emailIngest,
  leaveTrips,
  messages,
  notificationPrefs,
  proactiveMoments,
  pulseCardRatings,
  schedules,
  securityIncidentAttention,
  securityIncidents,
  situationPacks,
  suggestions,
  tasks,
} from './schema.js';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

const calendarConflictExpired = new Error('Pulse Calendar conflict expired before append');

/**
 * Admission is its own transaction boundary: no durable claim may exist
 * without the owner-visible message it represents. The owner row also
 * serializes distinct candidates and the privacy-erasure transaction.
 */
export function createPostgresPulseAdmissionRepository(
  db: Db,
  recheckRenewal?: PulseRenewalRecheck<Transaction>,
): Pick<PulseRepository, 'observationFence' | 'admitNotice'> {
  return {
    observationFence: (agentId) => postgresPrivacyObservationFence(db, agentId),
    async admitNotice(input) {
      validatePulseNotice(input);
      const admission = db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: agents.id, timeZone: agents.timezone })
          .from(agents)
          .where(eq(agents.id, input.agentId))
          // Admissions and erasure must serialize, while another notifier may
          // insert its fallback chat with an owner FK under the shared advisory
          // lock. KEY SHARE is compatible with this lock, avoiding the reverse
          // owner/advisory lock cycle without weakening erasure's UPDATE lock.
          .for('no key update');
        if (!owner) throw new Error('Pulse owner row gone');
        const fence = await postgresPrivacyObservationFence(tx as unknown as Db, input.agentId);
        if (fence !== input.observationFence)
          throw new Error('Privacy erasure changed during pulse observation');
        if (input.taskId) {
          const [task] = await tx
            .select({
              id: tasks.id,
              type: tasks.type,
              trust: tasks.trust,
              trigger: tasks.trigger,
            })
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), eq(tasks.agentId, input.agentId)));
          if (!task) throw new Error('Pulse task belongs to another owner');
          if (input.awarenessScheduleId) {
            if (awarenessTaskSchedule(task) !== input.awarenessScheduleId)
              return { status: 'permission-revoked' as const };
            const [row] = await tx
              .select()
              .from(schedules)
              .where(
                and(
                  eq(schedules.agentId, input.agentId),
                  eq(schedules.id, input.awarenessScheduleId),
                ),
              )
              .for('share');
            if (!currentAwarenessSchedule(row, input.agentId, input.awarenessScheduleId))
              return { status: 'permission-revoked' as const };
          }
        }
        const calendar = input.calendarDigestInterrupt
          ? currentCalendarDigestInterrupt(
              await readLockedPostgresCalendarDigest(tx, input.agentId, fence),
              input.calendarDigestInterrupt,
              input.moment,
              input.now,
            )
          : undefined;
        if (input.calendarDigestInterrupt && !calendar) return { status: 'stale-source' as const };
        if (calendar) {
          const [mentioned] = await tx
            .select({ id: commitmentDigestMentions.id })
            .from(commitmentDigestMentions)
            .where(
              and(
                eq(commitmentDigestMentions.agentId, input.agentId),
                eq(commitmentDigestMentions.momentKey, calendar.witness.digestKey),
              ),
            );
          if (mentioned) return { status: 'already-said' as const };
        }
        if (
          input.calendarConflictInterrupt &&
          !currentPulseCalendarConflict(
            (await readLockedPostgresHouseholdCalendar(tx as unknown as Db, input.agentId)).base,
            input.calendarConflictInterrupt,
            input.agentId,
            owner.timeZone,
            input.now,
          )
        )
          return { status: 'stale-source' as const };
        const [previous] = await tx
          .select({ id: proactiveMoments.id })
          .from(proactiveMoments)
          .where(
            and(
              eq(proactiveMoments.agentId, input.agentId),
              calendar
                ? inArray(proactiveMoments.momentKey, calendar.keys)
                : eq(proactiveMoments.momentKey, input.moment.key),
            ),
          );
        if (input.commitmentDeadline) {
          const expected = input.commitmentDeadline;
          const [current] = await tx
            .select()
            .from(commitments)
            .where(and(eq(commitments.agentId, input.agentId), eq(commitments.id, expected.id)))
            .for('share');
          if (
            input.moment.kind !== 'commitment-due' ||
            input.moment.key !== commitmentDueMomentKey(expected.id, expected.dueAt) ||
            !commitmentInterruptIsCurrent(current, input.agentId, expected, input.now)
          )
            return { status: 'stale-source' as const };
        }
        if (previous) return { status: 'already-said' as const };
        if (input.recoveryMailSources?.length) {
          const sources = input.recoveryMailSources;
          const keys = sources.map(({ channelMessageId }) => `mail-action:${channelMessageId}`);
          const [alreadyReported] = await tx
            .select({ id: proactiveMoments.id })
            .from(proactiveMoments)
            .where(
              and(
                eq(proactiveMoments.agentId, input.agentId),
                inArray(proactiveMoments.momentKey, keys),
              ),
            )
            .limit(1);
          if (alreadyReported) return { status: 'stale-source' as const };
          const current = await tx
            .select({
              id: emailIngest.id,
              channelMessageId: emailIngest.channelMessageId,
              status: emailIngest.obligationStatus,
            })
            .from(emailIngest)
            .where(
              and(
                eq(emailIngest.agentId, input.agentId),
                inArray(
                  emailIngest.id,
                  sources.map(({ id }) => id),
                ),
              ),
            )
            .for('share');
          if (
            sources.some(
              (source) =>
                !current.some(
                  (row) =>
                    row.id === source.id &&
                    row.channelMessageId === source.channelMessageId &&
                    !handledRecoveryMail(row.status),
                ),
            )
          )
            return { status: 'stale-source' as const };
        }
        const leaveTrip =
          input.leaveTripSource || input.fixedLeaveLead
            ? await readPostgresLeaveTrip(tx, input.agentId)
            : null;
        if (input.fixedLeaveLead) {
          if (
            leaveTrip &&
            !input.fixedLeaveLead.allowWhileTripPending &&
            leaveTripSupersedesFixedLead(leaveTrip) &&
            isLeaveTripOccurrence(leaveTrip.plan, input.fixedLeaveLead)
          )
            return { status: 'already-said' as const };
          const prefix = leaveTripMomentPrefix(input.agentId, input.fixedLeaveLead);
          if (prefix) {
            const [covered] = await tx
              .select({ id: proactiveMoments.id })
              .from(proactiveMoments)
              .where(
                and(
                  eq(proactiveMoments.agentId, input.agentId),
                  like(proactiveMoments.momentKey, `${prefix}%`),
                ),
              )
              .limit(1);
            if (covered) return { status: 'already-said' as const };
          }
        }
        let publishedTrip: ReturnType<typeof publishedLeaveTrip> | undefined;
        if (input.leaveTripSource) {
          if (
            !leaveTripAdmissionCurrent(
              leaveTrip,
              input.leaveTripSource,
              input.moment.key,
              input.now,
            ) ||
            !(await postgresLeaveTripAuthority(tx as unknown as Db, input.agentId, leaveTrip.plan))
          )
            return { status: 'stale-source' as const };
          const fixedKeys = input.leaveTripSource.fixedLeadKeys;
          for (const fixedKey of fixedKeys) {
            const [fixed] = await tx
              .select({ id: proactiveMoments.id })
              .from(proactiveMoments)
              .where(
                and(
                  eq(proactiveMoments.agentId, input.agentId),
                  eq(proactiveMoments.momentKey, fixedKey),
                ),
              );
            if (fixed) return { status: 'already-said' as const };
          }
          publishedTrip = publishedLeaveTrip(leaveTrip, input.leaveTripSource, randomUUID());
        }
        let resolutionPart: ReturnType<typeof pulseMailResolutionPart> = null;
        let notice = input.notice;
        let summary = input.moment.summary;
        if (input.renewalDigest) {
          if (!recheckRenewal) return { status: 'stale-source' as const };
          const history = await tx
            .select({ momentKey: proactiveMoments.momentKey, summary: proactiveMoments.summary })
            .from(proactiveMoments)
            .where(
              and(
                eq(proactiveMoments.agentId, input.agentId),
                eq(proactiveMoments.kind, 'renewal'),
              ),
            )
            .limit(RENEWAL_LEDGER_LIMIT + 1);
          if (history.length > RENEWAL_LEDGER_LIMIT)
            throw new Error('Renewal ledger exceeded bound');
          const batch = await prepareRenewalDigestNotice(
            { ...input, renewalDigest: input.renewalDigest },
            owner.timeZone,
            history,
            (fences) =>
              recheckRenewal(
                tx,
                { agentId: owner.id, timeZone: owner.timeZone },
                fences,
                input.now,
              ),
          );
          if (batch.status !== 'ready') return batch;
          notice = batch.notice;
          summary = batch.summary;
        }
        if (input.bookingSource) {
          const source = input.bookingSource;
          const [current] = await tx
            .select()
            .from(emailBookingOccurrences)
            .where(
              and(
                eq(emailBookingOccurrences.agentId, input.agentId),
                eq(emailBookingOccurrences.bookingKey, source.bookingKey),
              ),
            )
            .for('update');
          if (
            !current ||
            current.sourceAuthenticated !== true ||
            current.version !== source.version ||
            !['confirmed', 'rescheduled'].includes(current.lifecycle)
          )
            return { status: 'stale-source' as const };
          const proposal = input.suggestion;
          if (!proposal) throw new Error('Missing trip proposal');
          const [saved] = await tx
            .select({ id: situationPacks.id })
            .from(situationPacks)
            .where(
              and(
                eq(situationPacks.agentId, input.agentId),
                eq(situationPacks.creationKey, tripPackMomentKey(source.bookingKey)),
              ),
            )
            .limit(1);
          const history = await tx
            .select({
              status: suggestions.status,
              bookingVersion: suggestions.bookingVersion,
              expiresAt: suggestions.expiresAt,
            })
            .from(suggestions)
            .where(
              and(
                eq(suggestions.agentId, input.agentId),
                eq(suggestions.bookingKey, source.bookingKey),
                eq(suggestions.origin, 'trip-pack'),
              ),
            )
            .limit(PULSE_TRIP_PROPOSAL_HISTORY_LIMIT + 1);
          if (
            saved ||
            !tripPackMayPublish(
              {
                lifecycle: current.lifecycle,
                version: source.version,
                departure: proposal.expiresAt,
              },
              history,
            )
          )
            return { status: 'already-said' as const };
        }
        if (input.emailSource) {
          const source = input.emailSource;
          const [current] = await tx
            .select()
            .from(emailIngest)
            .where(
              and(
                eq(emailIngest.agentId, input.agentId),
                eq(emailIngest.channelMessageId, source.channelMessageId),
              ),
            )
            .for('update');
          if (
            !current ||
            current.providerThreadId !== source.threadId ||
            current.providerMessageId !== source.providerMessageId ||
            current.obligationVersion !== source.obligationVersion ||
            !current.actionable ||
            !emailIngestReadable(current) ||
            (source.practiceChange !== undefined &&
              practiceChangeFromMail(current)?.dateEvidence !==
                source.practiceChange.dateEvidence) ||
            !['unknown', 'open', 'snoozed'].includes(current.obligationStatus) ||
            (current.obligationStatus === 'snoozed' &&
              current.obligationSnoozedUntil &&
              current.obligationSnoozedUntil > input.now)
          )
            return { status: 'stale-source' as const };
          if (source.billInvoice) {
            const invoice = admittedBillEmailEvidence(current);
            if (
              invoice?.kind !== 'invoice' ||
              invoice.identity !== source.billInvoice.identity ||
              invoice.evidenceLine !== source.billInvoice.evidenceLine ||
              invoice.dueDate > pulseBillDueThrough(owner.timeZone, input.now) ||
              current.obligationDecision ||
              (await readPostgresEmailBillStatus(tx, input.agentId, invoice, input.now)).kind !==
                'due'
            )
              return { status: 'stale-source' as const };
          }
          const [latest] = await tx
            .select({ channelMessageId: emailIngest.channelMessageId })
            .from(emailIngest)
            .where(
              and(
                eq(emailIngest.agentId, input.agentId),
                eq(emailIngest.providerThreadId, source.threadId),
              ),
            )
            .orderBy(
              sql`COALESCE(${emailIngest.providerReceivedAt}, ${emailIngest.createdAt}) DESC`,
              sql`COALESCE(${emailIngest.providerMessageId}, ${emailIngest.channelMessageId}) DESC`,
            )
            .limit(1);
          if (latest?.channelMessageId !== source.channelMessageId)
            return { status: 'stale-source' as const };
          resolutionPart = pulseMailResolutionPart(input.moment, source, current);
        }
        if (input.securityIncident) {
          const [incident] = await tx
            .select()
            .from(securityIncidents)
            .where(
              and(
                eq(securityIncidents.agentId, input.agentId),
                eq(securityIncidents.id, input.securityIncident.id),
              ),
            )
            .for('update');
          if (!incident || incident.revision !== input.securityIncident.revision)
            return { status: 'already-said' as const };
          if (
            incident.decisionRevision === incident.revision &&
            (incident.disposition === 'expected' || incident.disposition === 'dismissed')
          )
            return { status: 'already-said' as const };
          const [attention] = await tx
            .select({ id: securityIncidentAttention.id })
            .from(securityIncidentAttention)
            .where(
              and(
                eq(securityIncidentAttention.agentId, input.agentId),
                eq(securityIncidentAttention.incidentId, input.securityIncident.id),
                eq(securityIncidentAttention.revision, input.securityIncident.revision),
              ),
            );
          if (attention) return { status: 'already-said' as const };
        }
        if (input.moment.kind !== 'sweep-recovery' && input.moment.kind !== 'watchdog-outage') {
          const [prefs] = await tx
            .select({
              cap: notificationPrefs.ambientDailyCap,
              disabled: notificationPrefs.disabledPulseKinds,
            })
            .from(notificationPrefs)
            .where(eq(notificationPrefs.agentId, input.agentId));
          if (
            isPulseKindDisabled(
              input.leaveTripSource ? 'event-lead' : input.moment.kind,
              Boolean(input.securityIncident),
              prefs?.disabled,
            )
          )
            return { status: 'kind-disabled' as const };
          const cap = pulseDailyCap(input.pacing.dailyCap, prefs?.cap ?? null);
          const [delivered] = await tx
            .select({ value: count() })
            .from(proactiveMoments)
            .where(
              and(
                eq(proactiveMoments.agentId, input.agentId),
                gte(proactiveMoments.deliveredAt, input.pacing.windowSince),
              ),
            );
          if (Number(delivered?.value ?? 0) >= cap) return { status: 'daily-cap' as const };

          const [recent] = await tx
            .select({ id: proactiveMoments.id })
            .from(proactiveMoments)
            .where(
              and(
                eq(proactiveMoments.agentId, input.agentId),
                gte(proactiveMoments.deliveredAt, input.pacing.gapSince),
              ),
            )
            .limit(1);
          if (recent) return { status: 'min-gap' as const };
        }

        if (input.securityIncident) {
          await tx.insert(securityIncidentAttention).values({
            id: randomUUID(),
            agentId: input.agentId,
            incidentId: input.securityIncident.id,
            revision: input.securityIncident.revision,
            producer: 'pulse',
            deliveryStatus: 'accepted',
            createdAt: input.now,
            updatedAt: input.now,
          });
        }

        const [primary] =
          input.moment.kind === 'renewal'
            ? []
            : await tx
                .select()
                .from(conversations)
                .where(
                  and(
                    eq(conversations.agentId, input.agentId),
                    eq(conversations.isPrimary, true),
                    eq(conversations.channel, 'chat'),
                    isNull(conversations.archivedAt),
                  ),
                )
                .for('update');
        let destination = primary;
        if (!destination) {
          // This is the shared lock used by every Notifications creator.
          const key = `watch-notifications:${input.agentId}`;
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
          const matches = await tx
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.agentId, input.agentId),
                eq(conversations.title, 'Notifications'),
              ),
            )
            .limit(2)
            .for('update');
          if (matches.length > 1) throw new Error('Ambiguous Notifications conversation');
          destination = matches[0];
          if (destination && (destination.channel !== 'chat' || destination.isPrimary))
            throw new Error('Notifications conversation identity mismatch');
          if (!destination) {
            [destination] = await tx
              .insert(conversations)
              .values({
                agentId: input.agentId,
                channel: 'chat',
                trust: 'assistant',
                title: 'Notifications',
                createdAt: input.now,
                updatedAt: input.now,
              })
              .returning();
          }
        }
        if (!destination) throw new Error('Failed to create pulse destination');
        const conflict = input.calendarConflictInterrupt;
        if (
          conflict &&
          !calendarConflictInterruptIsDue(
            conflict.startsAt,
            conflict.timeZone,
            new Date(Math.max(+input.now, Date.now())),
          )
        )
          // Roll back a new Notifications conversation if the cutoff passed
          // while its creation or an existing destination lock was pending.
          throw calendarConflictExpired;
        const parts: unknown[] = [
          { type: 'text', text: notice.text },
          ...notice.extraParts,
          ...(publishedTrip ? [leaveTripPhonePublicationWitness(publishedTrip)] : []),
          ...(resolutionPart ? [resolutionPart] : []),
        ];
        let suggestionCreated = false;
        if (input.suggestion) {
          const [created] = await tx
            .insert(suggestions)
            .values({
              ...input.suggestion,
              ...(input.bookingSource
                ? {
                    bookingKey: input.bookingSource.bookingKey,
                    bookingVersion: input.bookingSource.version,
                  }
                : {}),
              agentId: input.agentId,
              conversationId: destination.id,
              createdAt: input.now,
              updatedAt: input.now,
            })
            .onConflictDoNothing({ target: [suggestions.agentId, suggestions.sourceRef] })
            .returning();
          if (created) {
            parts.push({
              type: 'suggestion',
              suggestionId: created.id,
              summary: created.summary,
              proposedAction: created.proposedAction,
            });
            suggestionCreated = true;
          }
        }
        const messageId =
          publishedPulseNoticeId(input.agentId, input.moment.kind, input.moment.key) ??
          randomUUID();
        const momentId = randomUUID();
        await tx.insert(messages).values({
          id: messageId,
          conversationId: destination.id,
          taskId: input.taskId,
          role: 'assistant',
          origin: 'assistant',
          text: notice.text,
          parts,
          createdAt: input.now,
        });
        await tx
          .update(conversations)
          .set({ updatedAt: input.now, archivedAt: null })
          .where(
            and(eq(conversations.id, destination.id), eq(conversations.agentId, input.agentId)),
          );
        await tx.insert(proactiveMoments).values({
          id: momentId,
          agentId: input.agentId,
          kind: input.moment.kind,
          momentKey: input.moment.key,
          summary,
          deliveredAt: input.now,
        });
        if (isPulseRatingCard(parts, input.moment.key, input.moment.kind))
          await tx.insert(pulseCardRatings).values({
            agentId: input.agentId,
            momentId,
            messageId,
            cardId: input.moment.key,
            deliveredAt: input.now,
          });
        if (publishedTrip)
          await tx
            .update(leaveTrips)
            .set({ revision: publishedTrip.revision, record: publishedTrip })
            .where(eq(leaveTrips.agentId, input.agentId));
        return {
          status: 'persisted' as const,
          momentId,
          messageId,
          conversationId: destination.id,
          suggestionCreated,
          ...(resolutionPart ? { mailResolutionVersion: resolutionPart.data.expectedVersion } : {}),
        };
      });
      return admission.catch((error: unknown) => {
        if (error === calendarConflictExpired) return { status: 'stale-source' as const };
        throw error;
      });
    },
  };
}

export function postgresPulseDeliveryClaims(db: Db): ReadPulseDeliveryClaims {
  return ({ agentId, since, until, limit }) =>
    db
      .select({ momentKey: proactiveMoments.momentKey, kind: proactiveMoments.kind })
      .from(proactiveMoments)
      .where(
        and(
          eq(proactiveMoments.agentId, agentId),
          gte(proactiveMoments.deliveredAt, since),
          lt(proactiveMoments.deliveredAt, until),
        ),
      )
      .limit(limit);
}
