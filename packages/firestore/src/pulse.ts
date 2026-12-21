import { createHash, randomUUID } from 'node:crypto';
import {
  admittedBillEmailEvidence,
  awarenessTaskSchedule,
  type BillNoticeScope,
  type BillPaymentPage,
  billDueMomentKey,
  billPaymentPageFromSource,
  type CalendarRecoveryObservation,
  calendarConflictInterruptIsDue,
  calendarRecoveryCursor,
  commitmentDueMomentKey,
  commitmentInterruptIsCurrent,
  commitmentIsActive,
  currentAwarenessSchedule,
  currentCalendarDigestInterrupt,
  currentPulseCalendarConflict,
  emailBookingOccurrenceId,
  emailIngestReadable,
  handledRecoveryMail,
  isLeaveTripOccurrence,
  isPulseKindDisabled,
  isPulseRatingCard,
  knownDirectPulseSender,
  type LeaveTripActivityEntry,
  leaveByNoModelDispatchWitness,
  leaveTripAdmissionCurrent,
  leaveTripMomentPrefix,
  leaveTripPhonePublicationWitness,
  leaveTripSupersedesFixedLead,
  mergeCalendarRecovery,
  momentReceiptId,
  monthlyRenewalTaskScope,
  PULSE_BILL_DISCOVERY_LIMIT,
  PULSE_TRIP_BOOKING_SCAN_LIMIT,
  PULSE_TRIP_PROPOSAL_HISTORY_LIMIT,
  type PulseBillMailQuery,
  type PulseCalendarSnapshot,
  type PulseCommitment,
  type PulseMail,
  type PulseNoticeInput,
  type PulseNoticeOutcome,
  type PulseRenewalRecheck,
  type PulseRepository,
  practiceChangeFromMail,
  prepareRenewalDigestNotice,
  publishedLeaveTrip,
  pulseBillDueThrough,
  pulseBillMailCandidate,
  pulseDailyCap,
  pulseMailCandidatePool,
  pulseMailResolutionPart,
  pulseNoticeMessageId,
  RENEWAL_LEDGER_LIMIT,
  type Records,
  renewalNoModelDispatchWitness,
  renewalScheduleGrant,
  type SuggestionRecord,
  securityIncidentId,
  tripPackMayPublish,
  tripPackMomentKey,
  validatePulseNotice,
} from '@assistant/persistence';
import type { SituationPackView } from '@assistant/persistence/situations';
import type {
  DocumentReference,
  DocumentSnapshot,
  QueryDocumentSnapshot,
  Transaction,
} from '@google-cloud/firestore';
import { readFirestoreEmailBillStatus } from './bill-email-evidence.js';
import { firestoreBillNotice } from './bill-notice.js';
import { readFirestoreDeliveryText } from './briefing.js';
import {
  readFirestoreCalendarDigest,
  readFirestoreHouseholdCalendarInTransaction,
} from './google-calendar-connections.js';
import {
  firestoreLeaveTripAuthority,
  nextLeaveTripActivity,
  parseFirestoreLeaveTrip,
} from './leave-trips.js';
import { monthlyPublicationHash } from './monthly-renewal-activity.js';
import { prepareMonthlyRenewalRatings } from './monthly-renewal-ratings.js';
import { FirestoreOwnerNoticeRepository } from './owner-notices.js';
import { pulseObservationGeneration as erasureGeneration } from './privacy-erasure.js';
import { firestorePulseCardRatings } from './pulse-card-ratings.js';
import { FirestoreSettingsRepository } from './settings.js';
import { FirestoreSituationPackReadRepository } from './situation-packs.js';
import {
  decodeRecord,
  documentKey,
  encodeRecord,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';
import { suggestionIdFor } from './suggestions.js';

/** Stored calendar events per owner: a day and a half of events plus a day of stale ones. */
const SNAPSHOT_LIMIT = 2_000;
/** Moments of one kind the pulse has ever said; one per change, far below this. */
const MOMENT_KEY_LIMIT = 5_000;
/** Recent actionable mail read before the finished-task check. */
const CANDIDATE_PAGE = 100;
const CANDIDATE_SCAN_BOUND = 10_000;
/** Soon-due open loops read before snoozes are dropped. */

function snapshotKey(calendarId: string, eventId: string): string {
  return JSON.stringify([calendarId, eventId]);
}

/** A stable id per `(agentId, calendarId, eventId)`: re-seen events update in place. */
function snapshotIdFor(agentId: string, calendarId: string, eventId: string): string {
  return `calendar-snapshot:${createHash('sha256')
    .update(JSON.stringify([agentId, calendarId, eventId]))
    .digest('hex')}`;
}

function assertOwnedIdentity(snapshot: DocumentSnapshot, agentId: string): void {
  const id = snapshot.get('id');
  if (
    typeof id !== 'string' ||
    documentKey(id) !== snapshot.id ||
    snapshot.get('agentId') !== agentId
  )
    throw new Error('Pulse record ownership or identity mismatch');
}

/**
 * The pulse on Firestore. The moment ledger is keyed by `(agentId, momentKey)`
 * like the PostgreSQL unique index; imported moments keep their random ids and
 * are found by query inside the admission transaction. A per-owner coordination
 * document serializes different moment keys as well as identical ones, and the
 * ledger, owner message and new suggestion commit together.
 */
export class FirestorePulseRepository implements PulseRepository {
  readonly kind = 'pulse-repository' as const;
  readonly readCardRatings: ReturnType<typeof firestorePulseCardRatings>;
  private readonly packs: FirestoreSituationPackReadRepository;

  constructor(
    readonly store: InstallationStore,
    private readonly recheckRenewal?: PulseRenewalRecheck<Transaction>,
    private readonly renewalExecution?: {
      taskId: string;
      occurrenceId: string;
      leaseToken: string;
      /** Existing callers supplied this lease only for an untouched first execution. */
      noModelDispatch?: boolean;
    },
  ) {
    this.packs = new FirestoreSituationPackReadRepository(store);
    this.readCardRatings = firestorePulseCardRatings(store);
  }

  async tripBookings(agentId: string) {
    const snapshot = await this.store
      .collection('emailBookingOccurrences')
      .where('agentId', '==', agentId)
      .where('sourceAuthenticated', '==', true)
      .limit(PULSE_TRIP_BOOKING_SCAN_LIMIT + 1)
      .get();
    if (snapshot.size > PULSE_TRIP_BOOKING_SCAN_LIMIT) return null;
    return snapshot.docs.map((doc) => {
      const row = decodeRecord<Records['emailBookingOccurrences']>(doc.data());
      // Native email ingestion stores the encoded document ID in the row.
      // Imported rows may still carry the logical ID.
      if (row.id === doc.id) {
        if (
          row.agentId !== agentId ||
          !/^[a-f0-9]{64}$/.test(row.bookingKey) ||
          doc.id !== documentKey(emailBookingOccurrenceId(agentId, row.bookingKey))
        )
          throw new Error('Pulse booking ownership or identity mismatch');
      } else {
        assertOwnedIdentity(doc, agentId);
      }
      return row;
    });
  }

  async deliveredSince(agentId: string, since: Date): Promise<number> {
    const result = await this.store
      .collection('proactiveMoments')
      .where('agentId', '==', agentId)
      .where('deliveredAt', '>=', since)
      .count()
      .get();
    return result.data().count;
  }

  async rankingState(agentId: string, keys: string[], digestKeys: string[] = []) {
    const settings = new FirestoreSettingsRepository(this.store, agentId);
    const [disabledKinds, previousDigests] = await Promise.all([
      settings.getDisabledPulseKinds(agentId),
      digestKeys.length
        ? this.store.db.getAll(
            ...digestKeys.map((key) =>
              this.store.doc('commitmentDigestMentions', momentReceiptId(agentId, key)),
            ),
          )
        : [],
    ]);
    const saidKeys: string[] = [];
    for (let i = 0; i < keys.length; i += 30) {
      const existing = await this.store
        .collection('proactiveMoments')
        .where('agentId', '==', agentId)
        .where('momentKey', 'in', keys.slice(i, i + 30))
        .select('momentKey')
        .get();
      for (const row of existing.docs) saidKeys.push(row.get('momentKey'));
    }
    for (const [index, row] of previousDigests.entries()) {
      const key = digestKeys[index];
      if (key && row.get('agentId') === agentId && row.get('momentKey') === key) saidKeys.push(key);
    }
    return { disabledKinds, saidKeys };
  }

  async eventLeadDisabled(agentId: string): Promise<boolean> {
    return (
      await new FirestoreSettingsRepository(this.store, agentId).getDisabledPulseKinds(agentId)
    ).includes('event-lead');
  }

  async commitmentDueDisabled(agentId: string): Promise<boolean> {
    return (
      await new FirestoreSettingsRepository(this.store, agentId).getDisabledPulseKinds(agentId)
    ).includes('commitment-due');
  }

  async ambientDailyCap(agentId: string): Promise<number | null> {
    const snapshot = await this.store.doc('notificationPrefs', agentId).get();
    if (!snapshot.exists || snapshot.get('agentId') !== agentId) return null;
    const cap = snapshot.get('ambientDailyCap');
    return typeof cap === 'number' && Number.isFinite(cap) ? cap : null;
  }

  async momentKeys(agentId: string, kind: string): Promise<string[]> {
    const snapshot = await this.store
      .collection('proactiveMoments')
      .where('agentId', '==', agentId)
      .where('kind', '==', kind)
      .select('momentKey')
      .limit(MOMENT_KEY_LIMIT + 1)
      .get();
    if (snapshot.size > MOMENT_KEY_LIMIT) throw new Error('Pulse moment scan exceeded bound');
    return snapshot.docs.flatMap((doc) => {
      const key = doc.get('momentKey');
      return typeof key === 'string' ? [key] : [];
    });
  }

  private async snapshotDocs(agentId: string): Promise<QueryDocumentSnapshot[]> {
    const snapshot = await this.store
      .collection('calendarEventSnapshots')
      .where('agentId', '==', agentId)
      .limit(SNAPSHOT_LIMIT + 1)
      .get();
    if (snapshot.size > SNAPSHOT_LIMIT) throw new Error('Calendar snapshot scan exceeded bound');
    return snapshot.docs;
  }

  async recordCalendarRecovery(
    agentId: string,
    fence: string | null,
    at: Date,
    complete: boolean,
    observations: readonly CalendarRecoveryObservation[],
  ): Promise<void> {
    const name = calendarRecoveryCursor(agentId);
    const ref = this.store.doc('maintenanceCursors', name);
    await this.store.db.runTransaction(async (tx) => {
      const [owner, erasure, prior] = await tx.getAll(
        this.store.doc('agents', agentId),
        this.store.doc('privacyErasureJobs', agentId),
        ref,
      );
      if (owner?.get('id') !== agentId || !erasure || erasureGeneration(erasure, agentId) !== fence)
        return;
      const cursor = mergeCalendarRecovery(prior?.get('cursor'), fence, at, complete, observations);
      tx.set(ref, { name, cursor, updatedAt: at });
    });
  }

  async calendarSnapshot(agentId: string): Promise<PulseCalendarSnapshot[]> {
    return (await this.snapshotDocs(agentId)).flatMap((doc) => {
      const row = decodeRecord<Records['calendarEventSnapshots']>(doc.data());
      if (row.agentId !== agentId || typeof row.calendarId !== 'string') return [];
      return [
        {
          calendarId: row.calendarId,
          eventId: row.eventId,
          iCalUID: row.iCalUID ?? null,
          summary: row.summary,
          start: row.start,
          end: row.end,
          status: row.status ?? null,
          attendeeResponseHash: row.attendeeResponseHash ?? {},
        },
      ];
    });
  }

  async syncCalendarSnapshot(
    agentId: string,
    input: Parameters<PulseRepository['syncCalendarSnapshot']>[1],
  ): Promise<void> {
    const docs = await this.snapshotDocs(agentId);
    const existing = new Map<
      string,
      { ref: DocumentReference; id: string; updatedAt: Date | null }
    >();
    for (const doc of docs) {
      const row = decodeRecord<Records['calendarEventSnapshots']>(doc.data());
      if (row.agentId !== agentId || typeof row.id !== 'string') continue;
      existing.set(snapshotKey(row.calendarId, row.eventId), {
        ref: doc.ref,
        id: row.id,
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt : null,
      });
    }
    const writer = this.store.db.bulkWriter();
    const touched = new Set<string>();
    for (const { calendarId, eventId } of input.cancelled) {
      const key = snapshotKey(calendarId, eventId);
      const found = existing.get(key);
      if (found) writer.delete(found.ref);
      touched.add(key);
    }
    for (const row of input.seen) {
      const key = snapshotKey(row.calendarId, row.eventId);
      if (touched.has(key)) continue;
      touched.add(key);
      // Imported rows keep their ids; new rows get the stable id.
      const found = existing.get(key);
      const id = found?.id ?? snapshotIdFor(agentId, row.calendarId, row.eventId);
      const ref = found?.ref ?? this.store.doc('calendarEventSnapshots', id);
      const record: Records['calendarEventSnapshots'] = {
        id,
        agentId,
        calendarId: row.calendarId,
        eventId: row.eventId,
        iCalUID: row.iCalUID,
        summary: row.summary,
        start: row.start,
        end: row.end,
        status: row.status,
        attendeeResponseHash: row.attendeeResponseHash,
        updatedAt: input.now,
      };
      writer.set(ref, encodeRecord(record));
    }
    // Rows not seen for a day are long past or already reported.
    for (const [key, found] of existing) {
      if (touched.has(key)) continue;
      if (found.updatedAt && found.updatedAt < input.staleBefore) writer.delete(found.ref);
    }
    await writer.close();
  }

  private async momentAlreadyAdmitted(agentId: string, key: string): Promise<boolean> {
    // Query also finds imported ledger rows with their original random identity.
    const prior = await this.store
      .collection('proactiveMoments')
      .where('agentId', '==', agentId)
      .where('momentKey', '==', key)
      .limit(1)
      .get();
    return !prior.empty;
  }

  billStatus(...args: Parameters<NonNullable<PulseRepository['billStatus']>>) {
    return readFirestoreEmailBillStatus(this.store, ...args);
  }

  private async latestMailInThread(agentId: string, threadId: string) {
    const thread = await this.store
      .collection('emailIngest')
      .where('agentId', '==', agentId)
      .where('providerThreadId', '==', threadId)
      .limit(10_001)
      .get();
    if (thread.size > 10_000) throw new Error('Pulse email thread scan exceeded bound');
    return (
      thread.docs
        .map((candidate) => decodeRecord<Records['emailIngest']>(candidate.data()))
        .filter((candidate) => candidate.agentId === agentId)
        .sort((a, b) => {
          const at = a.providerReceivedAt?.getTime() ?? a.createdAt.getTime();
          const bt = b.providerReceivedAt?.getTime() ?? b.createdAt.getTime();
          return at === bt
            ? String(a.providerMessageId ?? a.channelMessageId).localeCompare(
                String(b.providerMessageId ?? b.channelMessageId),
              )
            : at - bt;
        })
        .at(-1)?.channelMessageId ?? null
    );
  }

  async dueBillMail(agentId: string, input: PulseBillMailQuery): Promise<PulseMail[]> {
    if (input.limit <= 0) return [];
    const page = await this.store
      .collection('emailIngest')
      .where('agentId', '==', agentId)
      .where('actionable', '==', true)
      .where('billEvidence.kind', '==', 'invoice')
      .where('billEvidence.dueDate', input.dueDayOnly ? '==' : '<=', input.dueThrough)
      .orderBy('billEvidence.dueDate', 'desc')
      .limit(PULSE_BILL_DISCOVERY_LIMIT)
      .get();
    const candidates: PulseMail[] = [];
    const latestByThread = new Map<string, string | null>();
    for (const doc of page.docs) {
      const row = decodeRecord<Records['emailIngest']>(doc.data());
      if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id || row.agentId !== agentId)
        continue;
      const candidate = pulseBillMailCandidate(row, input);
      if (!candidate) continue;
      if (
        !input.dueDayOnly &&
        (await this.momentAlreadyAdmitted(
          agentId,
          billDueMomentKey(candidate.billInvoice.identity),
        ))
      )
        continue;
      if ((await this.billStatus(agentId, candidate.billInvoice, input.now)).kind !== 'due')
        continue;
      let latest = latestByThread.get(candidate.providerThreadId);
      if (latest === undefined) {
        latest = await this.latestMailInThread(agentId, candidate.providerThreadId);
        latestByThread.set(candidate.providerThreadId, latest);
      }
      if (latest !== row.channelMessageId) continue;
      candidates.push(candidate);
      if (candidates.length >= input.limit) break;
    }
    return candidates;
  }

  async actionableMail(
    agentId: string,
    input: { since: Date; until: Date; now: Date; minImportance: number; limit: number },
  ): Promise<PulseMail[]> {
    const base = this.store
      .collection('emailIngest')
      .where('agentId', '==', agentId)
      .where('actionable', '==', true)
      .where('createdAt', '>=', input.since)
      .where('createdAt', '<=', input.now)
      .where('importance', '>=', input.minImportance)
      .orderBy('importance', 'desc')
      .orderBy('createdAt', 'asc')
      .orderBy('id', 'asc');
    if (input.limit <= 0) return [];
    const candidates = pulseMailCandidatePool(
      input.limit,
      await new FirestoreSettingsRepository(this.store, agentId).getDisabledPulseKinds(agentId),
    );
    const latestByThread = new Map<string, string | null>();
    const seenIncidents = new Set<string>();
    let cursor: QueryDocumentSnapshot | undefined;
    let scanned = 0;
    for (;;) {
      let query = base.limit(CANDIDATE_PAGE);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      for (const doc of page.docs) {
        const row = decodeRecord<Records['emailIngest']>(doc.data());
        if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id || row.agentId !== agentId)
          continue;
        if (!emailIngestReadable(row)) continue;
        const practiceChange = practiceChangeFromMail(row);
        if (!practiceChange && row.createdAt > input.until) continue;
        if (practiceChange && new Date(practiceChange.iso) <= input.now) continue;
        if (!practiceChange && !row.securityIncidentId && admittedBillEmailEvidence(row)) continue;
        if (!row.providerThreadId) continue;
        if (row.obligationStatus === 'resolved' || row.obligationStatus === 'superseded') continue;
        if (
          row.obligationStatus === 'snoozed' &&
          row.obligationSnoozedUntil &&
          row.obligationSnoozedUntil > input.now
        )
          continue;
        let latest = latestByThread.get(row.providerThreadId);
        if (latest === undefined) {
          latest = await this.latestMailInThread(agentId, row.providerThreadId);
          latestByThread.set(row.providerThreadId, latest);
        }
        if (latest !== row.channelMessageId) continue;
        let security: Pick<
          PulseMail,
          | 'securityIncidentId'
          | 'securityRevision'
          | 'securityDisposition'
          | 'securityDecisionRevision'
        > = {};
        let momentKey = `mail-action:${row.channelMessageId}`;
        if (row.securityIncidentId) {
          const incidentSnapshot = await this.store
            .doc('securityIncidents', row.securityIncidentId)
            .get();
          if (!incidentSnapshot.exists) continue;
          const incident = decodeRecord<Records['securityIncidents']>(incidentSnapshot.data());
          if (incident.id !== row.securityIncidentId || incident.agentId !== agentId) continue;
          if (
            incident.decisionRevision === incident.revision &&
            (incident.disposition === 'expected' || incident.disposition === 'dismissed')
          )
            continue;
          if (seenIncidents.has(incident.id)) continue;
          const attentionId = securityIncidentId(
            agentId,
            `attention:${incident.id}:${incident.revision}`,
          );
          if ((await this.store.doc('securityIncidentAttention', attentionId).get()).exists)
            continue;
          security = {
            securityIncidentId: incident.id,
            securityRevision: incident.revision,
            securityDisposition: incident.disposition,
            securityDecisionRevision: incident.decisionRevision,
          };
          momentKey = `security-incident:${incident.id}:r${incident.revision}`;
        }

        if (await this.momentAlreadyAdmitted(agentId, momentKey)) continue;
        if (row.securityIncidentId) seenIncidents.add(row.securityIncidentId);
        const full = candidates.add({
          channelMessageId: row.channelMessageId,
          providerThreadId: row.providerThreadId,
          providerMessageId: row.providerMessageId ?? null,
          obligationVersion: row.obligationVersion ?? 0,
          fromEmail: row.fromEmail,
          fromName: row.fromName ?? null,
          subject: row.subject,
          category: row.category,
          importance: row.importance,
          obligationStatus: row.obligationStatus ?? 'unknown',
          ...(knownDirectPulseSender(row) ? { knownDirectSender: true } : {}),
          ...(practiceChange ? { practiceChange } : {}),
          ...security,
        });
        if (full) return candidates.rows;
      }
      scanned += page.size;
      if (page.size < CANDIDATE_PAGE) return candidates.rows;
      if (scanned >= CANDIDATE_SCAN_BOUND) {
        if (candidates.rows.length >= input.limit) return candidates.rows;
        throw new Error('Pulse mail candidate scan exceeded its bound');
      }
      cursor = page.docs.at(-1);
    }
  }

  async dueCommitments(
    agentId: string,
    input: { now: Date; until: Date; limit: number },
  ): Promise<PulseCommitment[]> {
    const base = this.store
      .collection('commitments')
      .where('agentId', '==', agentId)
      .where('status', 'in', ['open', 'stale', 'snoozed'])
      .where('dueAt', '>=', input.now)
      .where('dueAt', '<=', input.until)
      .orderBy('dueAt', 'asc')
      .orderBy('id', 'asc');
    const rows: PulseCommitment[] = [];
    let cursor: QueryDocumentSnapshot | undefined;
    let scanned = 0;
    for (;;) {
      let query = base.limit(CANDIDATE_PAGE);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      for (const doc of page.docs) {
        const row = decodeRecord<Records['commitments']>(doc.data());
        if (
          typeof row.id !== 'string' ||
          documentKey(row.id) !== doc.id ||
          row.agentId !== agentId ||
          !(row.dueAt instanceof Date) ||
          !commitmentIsActive(row, input.now)
        )
          continue;
        if (await this.momentAlreadyAdmitted(agentId, commitmentDueMomentKey(row.id, row.dueAt)))
          continue;
        rows.push({
          id: row.id,
          title: row.title,
          nextAction: row.nextAction,
          dueAt: row.dueAt,
          updatedAt: row.updatedAt,
          confidence: row.confidence,
        });
        if (rows.length >= input.limit) return rows;
      }
      scanned += page.size;
      if (page.size < CANDIDATE_PAGE) return rows;
      if (scanned >= CANDIDATE_SCAN_BOUND)
        throw new Error('Pulse commitment candidate scan exceeded its bound');
      cursor = page.docs.at(-1);
    }
  }

  async billNoticeSnoozeAvailable(agentId: string, scope: BillNoticeScope): Promise<boolean> {
    const state = await firestoreBillNotice(this.store, agentId, scope);
    return state?.status === 'active' && state.version === 0;
  }

  async observationFence(agentId: string): Promise<string | null> {
    return erasureGeneration(await this.store.doc('privacyErasureJobs', agentId).get(), agentId);
  }

  async admitNotice(input: PulseNoticeInput): Promise<PulseNoticeOutcome> {
    validatePulseNotice(input);
    const id = proactiveMomentDocumentId(input.agentId, input.moment.key);
    const ref = this.store.doc('proactiveMoments', id);
    const messageId = pulseNoticeMessageId(input.agentId, input.moment.key);
    const messageRef = this.store.doc('messages', messageId);
    const coordinationRef = this.store.doc('coordination', `pulse-admission:${input.agentId}`);
    const imported = this.store
      .collection('proactiveMoments')
      .where('agentId', '==', input.agentId)
      .where('momentKey', '==', input.moment.key)
      .limit(2);
    const notices = new FirestoreOwnerNoticeRepository(this.store, input.agentId);
    return this.store.db.runTransaction(async (tx) => {
      // A point read/write makes distinct candidates contend; query-only
      // deduplication would not serialize two previously absent moment keys.
      const coordination = await tx.get(coordinationRef);
      if (coordination.exists && coordination.get('agentId') !== input.agentId)
        throw new Error('Pulse coordination belongs to another owner');
      const erasure = await tx.get(this.store.doc('privacyErasureJobs', input.agentId));
      if (erasureGeneration(erasure, input.agentId) !== input.observationFence)
        throw new Error('Privacy erasure changed during pulse observation');
      // Scope checks also apply to retries and suppressed candidates. Routing
      // resolves a destination without staging a marker or conversation write.
      const destination = await notices.prepareNoticeInTransaction(
        tx,
        input.taskId,
        input.moment.kind === 'renewal' ? 'notifications' : 'default',
      );
      if (input.awarenessScheduleId && input.taskId) {
        const [task, schedule] = await Promise.all([
          tx.get(this.store.doc('tasks', input.taskId)),
          tx.get(this.store.doc('schedules', input.awarenessScheduleId)),
        ]);
        if (
          !task.exists ||
          !schedule.exists ||
          awarenessTaskSchedule(decodeRecord<Records['tasks']>(task.data())) !==
            input.awarenessScheduleId ||
          !currentAwarenessSchedule(
            decodeRecord<Records['schedules']>(schedule.data()),
            input.agentId,
            input.awarenessScheduleId,
          )
        )
          return { status: 'permission-revoked' };
      }
      const [byId, byKey] = await Promise.all([tx.get(ref), tx.get(imported)]);
      for (const existing of [byId, ...byKey.docs]) {
        if (!existing.exists) continue;
        assertOwnedIdentity(existing, input.agentId);
        if (existing.get('momentKey') !== input.moment.key)
          throw new Error('Pulse moment identity collision');
      }
      // Imported ledger-only claims are inert: their notice history is unknown.
      if (byId.exists || !byKey.empty) return { status: 'already-said' };
      if (input.calendarDigestInterrupt) {
        const calendar = currentCalendarDigestInterrupt(
          await readFirestoreCalendarDigest(tx, this.store, input.agentId),
          input.calendarDigestInterrupt,
          input.moment,
          input.now,
        );
        if (!calendar) return { status: 'stale-source' };
        // A move can cross into the interrupt window just after Morning
        // saved that same revision. Read its exact claim inside admission.
        const digestKey = calendar.witness.digestKey;
        const morning = await tx.get(
          this.store.doc('commitmentDigestMentions', momentReceiptId(input.agentId, digestKey)),
        );
        if (morning.exists) {
          assertOwnedIdentity(morning, input.agentId);
          if (morning.get('momentKey') !== digestKey)
            throw new Error('Calendar digest receipt identity collision');
          return { status: 'already-said' };
        }
        const aliases = calendar.keys.filter((key) => key !== input.moment.key);
        if (aliases.length) {
          const prior = await tx.get(
            this.store
              .collection('proactiveMoments')
              .where('agentId', '==', input.agentId)
              .where('momentKey', 'in', aliases)
              .limit(1),
          );
          if (!prior.empty) return { status: 'already-said' };
        }
      }
      if (input.calendarConflictInterrupt) {
        const [calendar, owner] = await Promise.all([
          readFirestoreHouseholdCalendarInTransaction(tx, this.store, input.agentId),
          tx.get(this.store.doc('agents', input.agentId)),
        ]);
        if (
          owner.get('id') !== input.agentId ||
          !currentPulseCalendarConflict(
            calendar.base,
            input.calendarConflictInterrupt,
            input.agentId,
            owner.get('timezone'),
            input.now,
          )
        )
          return { status: 'stale-source' };
      }
      if (input.recoveryMailSources?.length) {
        const sources = input.recoveryMailSources;
        const keys = sources.map(({ channelMessageId }) => `mail-action:${channelMessageId}`);
        const alreadyReported = await tx.get(
          this.store
            .collection('proactiveMoments')
            .where('agentId', '==', input.agentId)
            .where('momentKey', 'in', keys)
            .limit(1),
        );
        if (!alreadyReported.empty) return { status: 'stale-source' };
        const rows = await tx.getAll(
          ...sources.map(({ id }) => this.store.doc('emailIngest', id)),
          { fieldMask: ['agentId', 'id', 'channelMessageId', 'obligationStatus'] },
        );
        if (
          sources.some(({ id, channelMessageId }, index) => {
            const row = rows[index];
            return (
              !row?.exists ||
              row.get('agentId') !== input.agentId ||
              row.get('id') !== id ||
              row.get('channelMessageId') !== channelMessageId ||
              handledRecoveryMail(row.get('obligationStatus'))
            );
          })
        )
          return { status: 'stale-source' };
      }
      if (input.commitmentDeadline) {
        const expected = input.commitmentDeadline;
        const snapshot = await tx.get(this.store.doc('commitments', expected.id));
        const current = snapshot.exists
          ? decodeRecord<Records['commitments']>(snapshot.data())
          : undefined;
        if (
          input.moment.kind !== 'commitment-due' ||
          input.moment.key !== commitmentDueMomentKey(expected.id, expected.dueAt) ||
          !commitmentInterruptIsCurrent(current, input.agentId, expected, input.now)
        )
          return { status: 'stale-source' };
      }
      const leaveTripRef = this.store.doc('leaveTrips', input.agentId);
      const leaveTripSnapshot =
        input.leaveTripSource || input.fixedLeaveLead ? await tx.get(leaveTripRef) : null;
      const leaveTrip = leaveTripSnapshot
        ? parseFirestoreLeaveTrip(leaveTripSnapshot, input.agentId)
        : null;
      if (input.fixedLeaveLead) {
        if (
          leaveTrip &&
          !input.fixedLeaveLead.allowWhileTripPending &&
          leaveTripSupersedesFixedLead(leaveTrip) &&
          isLeaveTripOccurrence(leaveTrip.plan, input.fixedLeaveLead)
        )
          return { status: 'already-said' };
        const prefix = leaveTripMomentPrefix(input.agentId, input.fixedLeaveLead);
        if (prefix) {
          // The prefix includes the owner identity. Verify the returned owner
          // as well before treating a ledger entry as authoritative.
          const coverage = await tx.get(
            this.store
              .collection('proactiveMoments')
              .where('momentKey', '>=', prefix)
              .where('momentKey', '<', prefix + '\uf8ff')
              .limit(1),
          );
          if (coverage.docs.some((doc) => doc.get('agentId') === input.agentId))
            return { status: 'already-said' };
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
          !(await firestoreLeaveTripAuthority(this.store, tx, input.agentId, leaveTrip.plan))
        )
          return { status: 'stale-source' };
        for (const fixedKey of input.leaveTripSource.fixedLeadKeys) {
          const fixed = await tx.get(
            this.store
              .collection('proactiveMoments')
              .where('agentId', '==', input.agentId)
              .where('momentKey', '==', fixedKey)
              .limit(1),
          );
          if (!fixed.empty) return { status: 'already-said' };
        }
        publishedTrip = publishedLeaveTrip(leaveTrip, input.leaveTripSource, randomUUID());
      }
      const independentLeaveTrip =
        publishedTrip &&
        !input.taskId &&
        input.leaveTripSource?.modelDispatch === 'none' &&
        isPulseRatingCard(input.notice.extraParts, input.moment.key, 'leave-by');
      const leaveTripDecision = (disposition: LeaveTripActivityEntry['disposition']) =>
        independentLeaveTrip
          ? nextLeaveTripActivity(
              leaveTripSnapshot?.get('leaveTripActivity'),
              input.observationFence,
              input.now,
              { momentKey: input.moment.key, recordedAtMs: +input.now, disposition },
            )
          : null;
      const recordLeaveTripHold = (
        disposition: Exclude<LeaveTripActivityEntry['disposition'], 'saved'>,
      ) => {
        const activity = leaveTripDecision(disposition);
        if (activity) tx.update(leaveTripRef, { leaveTripActivity: activity });
      };
      let renewalWitness: ReturnType<typeof renewalNoModelDispatchWitness> | undefined;
      let monthlyDecision:
        | {
            task: DocumentReference;
            lockedUntil: Date;
            occurrenceId: string;
            produced: number;
            previouslyReported: number | undefined;
            current: number;
            publicationHash: string | null;
          }
        | undefined;
      const recordMonthlyDecision = (
        disposition:
          | 'saved'
          | 'stale-source'
          | 'permission-revoked'
          | 'daily-cap'
          | 'min-gap'
          | 'already-said',
      ) => {
        if (!monthlyDecision || !(monthlyDecision.lockedUntil > this.store.now())) return;
        const { task, occurrenceId, produced, previouslyReported, current } = monthlyDecision;
        tx.update(task, {
          monthlyRenewalActivity: {
            version: 1,
            recordedAt: input.now,
            occurrenceId,
            momentKey: input.moment.key,
            messageId: disposition === 'saved' ? messageId : null,
            publicationHash: disposition === 'saved' ? monthlyDecision.publicationHash : null,
            produced,
            ...(previouslyReported !== undefined ? { previouslyReported } : {}),
            saved: disposition === 'saved' ? current : 0,
            held: {
              sourceChanged: disposition === 'permission-revoked' ? 0 : produced - current,
              permission: disposition === 'permission-revoked' ? produced : 0,
              dailyCap: disposition === 'daily-cap' ? current : 0,
              minGap: disposition === 'min-gap' ? current : 0,
            },
          },
        });
      };
      let monthlyRatings: ReturnType<typeof prepareMonthlyRenewalRatings> = null;
      let resolutionPart: ReturnType<typeof pulseMailResolutionPart> = null;
      let notice = input.notice;
      let paymentPage: BillPaymentPage | null = null;
      let summary = input.moment.summary;
      const recheckRenewal = this.recheckRenewal;
      if (input.renewalDigest) {
        if (!recheckRenewal) return { status: 'stale-source' };
        const owner = await tx.get(this.store.doc('agents', input.agentId));
        const timeZone = owner.get('timezone');
        if (owner.get('id') !== input.agentId || typeof timeZone !== 'string')
          return { status: 'stale-source' };
        const history = await tx.get(
          this.store
            .collection('proactiveMoments')
            .where('agentId', '==', input.agentId)
            .where('kind', '==', 'renewal')
            .select('momentKey', 'summary')
            .limit(RENEWAL_LEDGER_LIMIT + 1),
        );
        if (history.size > RENEWAL_LEDGER_LIMIT) throw new Error('Renewal ledger exceeded bound');
        let candidates: { produced: number; previouslyReported: number | undefined } | undefined;
        const batch = await prepareRenewalDigestNotice(
          { ...input, renewalDigest: input.renewalDigest },
          timeZone,
          history.docs.map((doc) => {
            const momentKey = doc.get('momentKey');
            const summary = doc.get('summary');
            if (typeof momentKey !== 'string' || typeof summary !== 'string')
              throw new Error('Invalid renewal ledger identity');
            return { momentKey, summary };
          }),
          (fences) => recheckRenewal(tx, { agentId: input.agentId, timeZone }, fences, input.now),
          (produced, previouslyReported) => {
            candidates = { produced, previouslyReported };
          },
        );
        const execution = this.renewalExecution;
        if (
          execution &&
          input.taskId === execution.taskId &&
          input.moment.kind === 'renewal' &&
          (batch.status === 'ready' || candidates)
        ) {
          const task = await tx.get(this.store.doc('tasks', execution.taskId));
          const lockedUntil = decodeRecord<{ lockedUntil?: Date }>(task.data() ?? {}).lockedUntil;
          if (
            task.get('id') === execution.taskId &&
            task.get('agentId') === input.agentId &&
            task.get('type') === 'scheduled' &&
            task.get('trigger.payload.job') === 'renewal.digest' &&
            task.get('externalEventId') === execution.occurrenceId &&
            task.get('status') === 'running' &&
            task.get('leaseToken') === execution.leaseToken &&
            lockedUntil instanceof Date &&
            lockedUntil > this.store.now()
          ) {
            const scheduled = decodeRecord<Records['tasks']>(task.data());
            const scope = monthlyRenewalTaskScope(scheduled);
            if (candidates && scope) {
              // There are no unseen sources to recheck on this path. Verify the
              // scheduled opt-in under the same lease without rereading mail.
              if (batch.status === 'already-said') {
                if (!/^[A-Za-z0-9_-]{1,256}$/u.test(scope.scheduleId)) return batch;
                const snapshot = await tx.get(this.store.doc('schedules', scope.scheduleId));
                const schedule = decodeRecord<Records['schedules'] | undefined>(snapshot.data());
                if (
                  !schedule ||
                  !renewalScheduleGrant(schedule, {
                    ...scope,
                    agentId: input.agentId,
                    timeZone,
                    now: input.now,
                  })
                )
                  return batch;
              }
              monthlyDecision = {
                task: task.ref,
                lockedUntil,
                occurrenceId: execution.occurrenceId,
                ...candidates,
                current: batch.status === 'ready' ? batch.items.length : 0,
                publicationHash:
                  batch.status === 'ready'
                    ? monthlyPublicationHash(batch.summary, batch.notice.extraParts[0]?.data.items)
                    : null,
              };
            }
            if (batch.status === 'ready') {
              monthlyRatings = prepareMonthlyRenewalRatings(
                scheduled,
                messageId,
                input.now,
                batch.items,
              );
              if (execution.noModelDispatch !== false)
                renewalWitness = renewalNoModelDispatchWitness(
                  execution.taskId,
                  execution.occurrenceId,
                );
            }
          }
        }
        if (batch.status !== 'ready') {
          recordMonthlyDecision(batch.status);
          return batch;
        }
        notice = batch.notice;
        summary = batch.summary;
      }
      if (input.bookingSource) {
        const source = input.bookingSource;
        const snapshot = await tx.get(
          this.store.doc(
            'emailBookingOccurrences',
            emailBookingOccurrenceId(input.agentId, source.bookingKey),
          ),
        );
        if (
          snapshot.get('agentId') !== input.agentId ||
          snapshot.get('bookingKey') !== source.bookingKey ||
          snapshot.get('sourceAuthenticated') !== true ||
          snapshot.get('version') !== source.version ||
          !['confirmed', 'rescheduled'].includes(snapshot.get('lifecycle'))
        )
          return { status: 'stale-source' };
        const proposal = input.suggestion;
        if (!proposal) throw new Error('Missing trip proposal');
        const [saved, previousProposals] = await Promise.all([
          tx.get(
            this.store
              .collection('situationPacks')
              .where('agentId', '==', input.agentId)
              .where('creationKey', '==', tripPackMomentKey(source.bookingKey))
              .limit(1),
          ),
          tx.get(
            this.store
              .collection('suggestions')
              .where('agentId', '==', input.agentId)
              .where('bookingKey', '==', source.bookingKey)
              .limit(PULSE_TRIP_PROPOSAL_HISTORY_LIMIT + 1),
          ),
        ]);
        if (previousProposals.size > PULSE_TRIP_PROPOSAL_HISTORY_LIMIT)
          return { status: 'already-said' };
        const history = previousProposals.docs.flatMap((doc) => {
          assertOwnedIdentity(doc, input.agentId);
          const row = decodeRecord<Records['suggestions']>(doc.data());
          return row.origin === 'trip-pack' ? [row] : [];
        });
        if (
          !saved.empty ||
          !tripPackMayPublish(
            {
              lifecycle: String(snapshot.get('lifecycle')),
              version: source.version,
              departure: proposal.expiresAt,
            },
            history,
          )
        )
          return { status: 'already-said' };
      }
      if (input.emailSource) {
        const source = input.emailSource;
        const thread = await tx.get(
          this.store
            .collection('emailIngest')
            .where('agentId', '==', input.agentId)
            .where('providerThreadId', '==', source.threadId)
            .limit(10_001),
        );
        if (thread.size > 10_000) return { status: 'stale-source' };
        const rows = thread.docs
          .map((doc) => {
            const row = decodeRecord<Records['emailIngest']>(doc.data());
            if (
              row.agentId !== input.agentId ||
              row.providerThreadId !== source.threadId ||
              typeof row.id !== 'string' ||
              documentKey(row.id) !== doc.id
            )
              throw new Error('Pulse email source identity mismatch');
            return row;
          })
          .sort(
            (a, b) =>
              (b.providerReceivedAt?.getTime() ?? b.createdAt.getTime()) -
                (a.providerReceivedAt?.getTime() ?? a.createdAt.getTime()) ||
              (b.providerMessageId ?? b.channelMessageId).localeCompare(
                a.providerMessageId ?? a.channelMessageId,
              ),
          );
        const current = rows[0];
        if (
          !current ||
          current.channelMessageId !== source.channelMessageId ||
          current.providerMessageId !== source.providerMessageId ||
          (current.obligationVersion ?? 0) !== source.obligationVersion ||
          !current.actionable ||
          !emailIngestReadable(current) ||
          (source.practiceChange !== undefined &&
            practiceChangeFromMail(current)?.dateEvidence !== source.practiceChange.dateEvidence) ||
          !['unknown', 'open', 'snoozed'].includes(current.obligationStatus ?? 'unknown') ||
          (current.obligationStatus === 'snoozed' &&
            current.obligationSnoozedUntil &&
            current.obligationSnoozedUntil > input.now)
        )
          return { status: 'stale-source' };
        resolutionPart = pulseMailResolutionPart(input.moment, source, current);
        if (source.billInvoice) {
          const invoice = admittedBillEmailEvidence(current);
          const owner = await tx.get(this.store.doc('agents', input.agentId));
          const timeZone = owner.get('timezone');
          if (
            owner.get('id') !== input.agentId ||
            typeof timeZone !== 'string' ||
            invoice?.kind !== 'invoice' ||
            invoice.identity !== source.billInvoice.identity ||
            invoice.evidenceLine !== source.billInvoice.evidenceLine ||
            invoice.dueDate > pulseBillDueThrough(timeZone, input.now) ||
            current.obligationDecision ||
            (await readFirestoreEmailBillStatus(this.store, input.agentId, invoice, input.now, tx))
              .kind !== 'due'
          )
            return { status: 'stale-source' };
          if (input.moment.kind === 'bill-due') {
            const text = await readFirestoreDeliveryText(
              this.store,
              input.agentId,
              current,
              tx,
              true,
            );
            if (text !== null)
              paymentPage = billPaymentPageFromSource(
                invoice,
                text,
                current.emailContentProvenance,
              );
          }
        }
      }
      const prefs = await tx.get(this.store.doc('notificationPrefs', input.agentId));
      if (prefs.exists && prefs.get('agentId') !== input.agentId)
        throw new Error('Notification preferences belong to another owner');
      if (
        isPulseKindDisabled(
          input.leaveTripSource ? 'event-lead' : input.moment.kind,
          Boolean(input.securityIncident),
          prefs.get('disabledPulseKinds'),
        )
      ) {
        recordLeaveTripHold('kind-disabled');
        return { status: 'kind-disabled' };
      }
      if (input.moment.kind !== 'sweep-recovery' && input.moment.kind !== 'watchdog-outage') {
        const dailyCap = pulseDailyCap(
          input.pacing.dailyCap,
          (prefs.exists ? (prefs.get('ambientDailyCap') ?? null) : null) as number | null,
        );
        if (dailyCap === 0) {
          recordMonthlyDecision('daily-cap');
          recordLeaveTripHold('daily-cap');
          return { status: 'daily-cap' };
        }
        const used = await tx.get(
          this.store
            .collection('proactiveMoments')
            .where('agentId', '==', input.agentId)
            .where('deliveredAt', '>=', input.pacing.windowSince)
            .limit(dailyCap)
            .count(),
        );
        if (used.data().count >= dailyCap) {
          recordMonthlyDecision('daily-cap');
          recordLeaveTripHold('daily-cap');
          return { status: 'daily-cap' };
        }
        const recent = await tx.get(
          this.store
            .collection('proactiveMoments')
            .where('agentId', '==', input.agentId)
            .where('deliveredAt', '>=', input.pacing.gapSince)
            .limit(1),
        );
        if (!recent.empty) {
          recordMonthlyDecision('min-gap');
          recordLeaveTripHold('min-gap');
          return { status: 'min-gap' };
        }
      }

      const existingMessage = await tx.get(messageRef);
      if (existingMessage.exists)
        throw new Error('Pulse notice exists without its admission ledger');
      let securityAttentionRef: ReturnType<InstallationStore['doc']> | null = null;
      if (input.securityIncident) {
        const incidentRef = this.store.doc('securityIncidents', input.securityIncident.id);
        const attentionId = securityIncidentId(
          input.agentId,
          `attention:${input.securityIncident.id}:${input.securityIncident.revision}`,
        );
        securityAttentionRef = this.store.doc('securityIncidentAttention', attentionId);
        const [incidentSnapshot, attentionSnapshot] = await Promise.all([
          tx.get(incidentRef),
          tx.get(securityAttentionRef),
        ]);
        if (attentionSnapshot.exists) return { status: 'already-said' };
        if (!incidentSnapshot.exists) return { status: 'already-said' };
        const incident = decodeRecord<Records['securityIncidents']>(incidentSnapshot.data());
        if (
          incident.id !== input.securityIncident.id ||
          incident.agentId !== input.agentId ||
          incident.revision !== input.securityIncident.revision ||
          (incident.decisionRevision === incident.revision &&
            (incident.disposition === 'expected' || incident.disposition === 'dismissed'))
        )
          return { status: 'already-said' };
      }
      let suggestion: SuggestionRecord | null = null;
      if (input.suggestion) {
        const proposal = input.suggestion;
        const suggestionId = suggestionIdFor(input.agentId, proposal.sourceRef);
        const suggestionRef = this.store.doc('suggestions', suggestionId);
        const existingSource = this.store
          .collection('suggestions')
          .where('agentId', '==', input.agentId)
          .where('sourceRef', '==', proposal.sourceRef)
          .limit(2);
        const [byProposalId, bySource] = await Promise.all([
          tx.get(suggestionRef),
          tx.get(existingSource),
        ]);
        for (const existing of [byProposalId, ...bySource.docs]) {
          if (!existing.exists) continue;
          assertOwnedIdentity(existing, input.agentId);
          if (existing.get('sourceRef') !== proposal.sourceRef)
            throw new Error('Pulse suggestion identity collision');
        }
        if (!byProposalId.exists && bySource.empty)
          suggestion = {
            id: suggestionId,
            agentId: input.agentId,
            conversationId: destination.row.id,
            summary: proposal.summary,
            proposedAction: proposal.proposedAction,
            sourceRef: proposal.sourceRef,
            origin: proposal.origin,
            bookingKey: input.bookingSource?.bookingKey ?? null,
            bookingVersion: input.bookingSource?.version ?? null,
            bookingCancellation: null,
            status: 'pending',
            expiresAt: proposal.expiresAt,
            snoozedUntil: null,
            acceptedTaskId: null,
            createdAt: input.now,
            updatedAt: input.now,
          };
      }
      const conflict = input.calendarConflictInterrupt;
      if (
        conflict &&
        !calendarConflictInterruptIsDue(
          conflict.startsAt,
          conflict.timeZone,
          new Date(Math.max(+input.now, +this.store.now())),
        )
      )
        return { status: 'stale-source' };
      const row: Records['proactiveMoments'] = {
        id,
        agentId: input.agentId,
        kind: input.moment.kind,
        summary,
        momentKey: input.moment.key,
        pinged: false,
        deliveredAt: input.now,
      };
      // No transaction reads or external work follow this point.
      recordMonthlyDecision('saved');
      tx.set(coordinationRef, {
        agentId: input.agentId,
        momentId: id,
        updatedAt: input.now,
      });
      if (securityAttentionRef) {
        tx.create(
          securityAttentionRef,
          encodeRecord({
            id: securityAttentionRef.id,
            agentId: input.agentId,
            incidentId: input.securityIncident?.id,
            revision: input.securityIncident?.revision,
            producer: 'pulse',
            deliveryStatus: 'accepted',
            createdAt: input.now,
            updatedAt: input.now,
          }),
        );
      }
      tx.create(ref, encodeRecord(row));
      if (monthlyRatings)
        tx.create(
          this.store.doc('pulseCardRatings', messageId),
          encodeRecord(monthlyRatings.binding),
        );
      if (isPulseRatingCard(input.notice.extraParts, input.moment.key, input.moment.kind))
        tx.create(
          this.store.doc('pulseCardRatings', messageId),
          encodeRecord({
            agentId: input.agentId,
            momentId: id,
            messageId,
            cardId: input.moment.key,
            deliveredAt: input.now,
            verdict: null,
            revision: 0,
            operationId: null,
            ratedAt: null,
          } satisfies Records['pulseCardRatings']),
        );
      if (publishedTrip) {
        const activity = leaveTripDecision('saved');
        tx.update(leaveTripRef, {
          ...publishedTrip,
          ...(activity ? { leaveTripActivity: activity } : {}),
        });
      }
      if (suggestion)
        tx.create(this.store.doc('suggestions', suggestion.id), encodeRecord(suggestion));
      const extraParts = paymentPage
        ? notice.extraParts.map((part) => {
            if (
              !part ||
              typeof part !== 'object' ||
              !('type' in part) ||
              part.type !== 'data-card' ||
              !('data' in part) ||
              !part.data ||
              typeof part.data !== 'object' ||
              !('kind' in part.data) ||
              part.data.kind !== 'proactive-alert' ||
              !('id' in part.data) ||
              part.data.id !== input.moment.key ||
              !('category' in part.data) ||
              part.data.category !== 'email'
            )
              return part;
            return { ...part, data: { ...part.data, billPaymentPage: paymentPage } };
          })
        : notice.extraParts;
      notices.appendNoticeInTransaction(tx, destination, {
        id: messageId,
        text: notice.text,
        ...(monthlyRatings ? { textPart: input.notice.text } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        now: input.now,
        extraParts: [
          ...extraParts,
          ...(monthlyRatings?.parts ?? []),
          ...(publishedTrip ? [leaveTripPhonePublicationWitness(publishedTrip)] : []),
          ...(publishedTrip && !input.taskId && input.leaveTripSource?.modelDispatch === 'none'
            ? [leaveByNoModelDispatchWitness(input.moment.key, input.now)]
            : []),
          ...(renewalWitness ? [renewalWitness] : []),
          ...(resolutionPart ? [resolutionPart] : []),
          ...(suggestion
            ? [
                {
                  type: 'suggestion',
                  suggestionId: suggestion.id,
                  summary: suggestion.summary,
                  proposedAction: suggestion.proposedAction,
                },
              ]
            : []),
        ],
      });
      return {
        status: 'persisted',
        momentId: id,
        messageId,
        conversationId: destination.row.id,
        suggestionCreated: suggestion !== null,
        ...(resolutionPart ? { mailResolutionVersion: resolutionPart.data.expectedVersion } : {}),
      };
    });
  }

  async markPinged(agentId: string, momentId: string, pinged: boolean): Promise<void> {
    await this.store.db.runTransaction(async (tx) => {
      const ref = this.store.doc('proactiveMoments', momentId);
      const snapshot = await tx.get(ref);
      if (!snapshot.exists || snapshot.get('agentId') !== agentId) return;
      tx.update(ref, { pinged });
    });
  }

  async situationPacks(agentId: string): Promise<SituationPackView[]> {
    return this.packs.list(agentId);
  }
}
