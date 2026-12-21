import type {
  BriefingInputs,
  BriefingMail,
  BriefingRepository,
  InvitationReminderSlot,
  Records,
} from '@assistant/persistence';
import {
  admittedBillEmailEvidence,
  briefingDeliveryFromSource,
  deliveryDateWindow,
  deliveryMorning,
  EVENING_DELIVERY_SCAN_LIMIT,
  emailBookingOccurrenceId,
  emailIngestReadable,
  isHouseholdHandoffTask,
  practiceChangeFromMail,
} from '@assistant/persistence';
import type { QueryDocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { readFirestoreEmailBillStatus } from './bill-email-evidence.js';
import { FirestoreOccasionToolRepository } from './occasion-tools.js';
import { FirestoreOwnerContextRepository } from './owner-context.js';
import { readFirestoreSchoolDeadlines } from './school-deadline-briefing.js';
import { reconcileFirestoreSchoolDeadlines } from './school-deadline-reconciliation.js';
import { readFirestoreSchoolDeadlinePreference } from './school-deadline-settings.js';
import { FirestoreSettingsRepository } from './settings.js';
import {
  createFirestoreSignalRepository,
  listBoundedFirestoreAuditSignals,
  readFirestoreInvitationReminders,
} from './signals.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

const PAGE = 200;
/**
 * Mail ingested in one briefing window. Newest is kept when a day's mail runs
 * past this; the briefing reports how many it scanned.
 */
const MAIL_SCAN_LIMIT = 2_000;
/** Pending approvals across the installation; far above any real backlog. */
const APPROVAL_SCAN_LIMIT = 1_000;
/** Recently stopped tasks read before archived ones are dropped. */
const ATTENTION_SCAN = 100;

function owned<T extends { id: string; agentId: string }>(
  doc: QueryDocumentSnapshot,
  agentId: string,
): T | null {
  const row = decodeRecord<T>(doc.data());
  return typeof row.id === 'string' && documentKey(row.id) === doc.id && row.agentId === agentId
    ? row
    : null;
}

/** Use the same ownership and body checks at discovery and inside publication. */
export async function readFirestoreDeliveryText(
  store: InstallationStore,
  agentId: string,
  ingest: Records['emailIngest'],
  tx?: Transaction,
  requireVisible = false,
): Promise<string | null> {
  const { admittedSourceId: sourceId, admittedSourceKind: sourceKind } = ingest;
  if (
    ingest.agentId !== agentId ||
    !sourceId ||
    (sourceKind !== 'message' && sourceKind !== 'automated_source')
  )
    return null;
  const sourceRef = store.doc(
    sourceKind === 'message' ? 'messages' : 'emailObserverSources',
    sourceId,
  );
  const source = await (tx ? tx.get(sourceRef) : sourceRef.get());
  if (!source.exists || source.get('channelMessageId') !== ingest.channelMessageId) return null;
  if (sourceKind === 'automated_source') {
    const body = source.get('body');
    return source.get('agentId') === agentId && typeof body === 'string' ? body : null;
  }
  if (requireVisible && source.get('hiddenAt') != null) return null;
  const conversationId = source.get('conversationId');
  const text = source.get('text');
  if (typeof conversationId !== 'string' || typeof text !== 'string') return null;
  const conversationRef = store.doc('conversations', conversationId);
  const conversation = await (tx ? tx.get(conversationRef) : conversationRef.get());
  return conversation.get('agentId') === agentId ? text : null;
}

/** The daily briefing's reads on Firestore: the same inputs as the PostgreSQL job. */
export class FirestoreBriefingRepository implements BriefingRepository {
  readonly kind = 'briefing-repository' as const;

  constructor(readonly store: InstallationStore) {}

  reconcileSchoolDeadlines(agentId: string, now: Date) {
    return reconcileFirestoreSchoolDeadlines(this.store, agentId, { now });
  }

  schoolDeadlinePreference(agentId: string) {
    return readFirestoreSchoolDeadlinePreference(this.store, agentId);
  }

  schoolDeadlines(agentId: string, cutoffDate: string, now: Date, recentSince?: Date) {
    return readFirestoreSchoolDeadlines(this.store, agentId, cutoffDate, now, recentSince);
  }

  invitationReminders(
    owner: { id: string; email: string; timezone: string },
    slot: InvitationReminderSlot,
    now: Date,
  ) {
    return readFirestoreInvitationReminders(this.store, owner, slot, now);
  }

  async shortNightEnabled(agentId: string): Promise<boolean> {
    const prefs = await new FirestoreSettingsRepository(this.store, agentId).getNotificationPrefs(
      agentId,
    );
    return prefs?.shortNightEnabled === true;
  }

  async deliveries(agentId: string, now: Date, timeZone: string) {
    const morning = deliveryMorning(now, timeZone);
    return morning ? this.deliveryCandidates(agentId, now, morning) : [];
  }

  shipmentAuditSource(agentId: string, now: Date, date: string) {
    return this.deliveryCandidates(agentId, now, deliveryDateWindow(date), false, true);
  }

  eveningDeliveries(agentId: string, now: Date, date: string) {
    return this.deliveryCandidates(agentId, now, deliveryDateWindow(date), true);
  }

  private async deliveryCandidates(
    agentId: string,
    now: Date,
    window: ReturnType<typeof deliveryDateWindow>,
    evening = false,
    audit = false,
  ) {
    const query = {
      agentId,
      kind: 'delivery' as const,
      from: window.from,
      to: window.to,
      asOf: now,
    };
    const signals = audit
      ? await listBoundedFirestoreAuditSignals(this.store, query, 30)
      : await createFirestoreSignalRepository(this.store).list(query);
    if (evening && signals.length > EVENING_DELIVERY_SCAN_LIMIT) return [];
    const deliveries = await Promise.all(
      signals.map(async (signal) => {
        const rows = await this.store
          .collection('emailIngest')
          .where('agentId', '==', agentId)
          .where('admittedSourceId', '==', signal.sourceRefs[0].id)
          .limit(2)
          .get();
        const doc = rows.docs[0];
        const row = rows.size === 1 && doc ? owned<Records['emailIngest']>(doc, agentId) : null;
        if (!row) return null;
        const text = await readFirestoreDeliveryText(
          this.store,
          agentId,
          row,
          undefined,
          evening || audit,
        );
        return text === null
          ? null
          : briefingDeliveryFromSource(
              signal,
              row,
              text,
              agentId,
              window.date,
              now,
              evening ? 'evening' : 'morning',
            );
      }),
    );
    return deliveries.filter((delivery) => delivery !== null);
  }

  async inputs(
    agentId: string,
    window: Parameters<BriefingRepository['inputs']>[1],
  ): Promise<BriefingInputs> {
    const [mail, bookings, attention, pending, goalDeltas, watchHits, occasions, commitments] =
      await Promise.all([
        this.mail(agentId, window.since, window.now),
        this.bookings(agentId),
        this.attention(agentId, window.since, window.attentionLimit),
        this.pending(agentId, window.now, window.pendingLimit),
        this.goalDeltas(agentId, window.since, window.goalLimit),
        this.watchHits(agentId, window.since, window.watchLimit),
        new FirestoreOccasionToolRepository(this.store, agentId).list(agentId, {
          includeReminderReceipts: true,
        }),
        new FirestoreOwnerContextRepository(this.store).listOpenCommitments({
          agentId,
          now: window.now,
          limit: 60,
        }),
      ]);
    return { mail, bookings, attention, pending, goalDeltas, watchHits, occasions, commitments };
  }

  async bookings(agentId: string) {
    const snapshot = await this.store
      .collection('emailBookingOccurrences')
      .where('agentId', '==', agentId)
      .limit(2_000)
      .get();
    return snapshot.docs.flatMap((doc) => {
      const row = decodeRecord<Records['emailBookingOccurrences']>(doc.data());
      if (row.agentId !== agentId || row.sourceAuthenticated !== true) return [];
      // Gmail intake stores the encoded document ID on booking rows. Portable
      // records can retain their logical ID.
      if (typeof row.id === 'string' && row.id && documentKey(row.id) === doc.id) return [row];
      return row.id === doc.id &&
        typeof row.bookingKey === 'string' &&
        row.bookingKey &&
        documentKey(emailBookingOccurrenceId(agentId, row.bookingKey)) === doc.id
        ? [row]
        : [];
    });
  }

  private async mail(agentId: string, since: Date, now: Date): Promise<BriefingMail[]> {
    const rows: Array<BriefingMail & { createdAt: Date }> = [];
    let cursor: QueryDocumentSnapshot | undefined;
    while (rows.length < MAIL_SCAN_LIMIT) {
      let query = this.store
        .collection('emailIngest')
        .where('agentId', '==', agentId)
        .where('createdAt', '>=', since)
        .orderBy('createdAt', 'desc')
        .limit(PAGE);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      for (const doc of page.docs) {
        const row = owned<Records['emailIngest']>(doc, agentId);
        if (!row || !(row.createdAt instanceof Date) || !emailIngestReadable(row)) continue;
        if (row.obligationStatus === 'superseded') continue;
        const bill = admittedBillEmailEvidence(row);
        if (bill?.kind === 'paid-in-full') continue;
        if (
          bill?.kind === 'invoice' &&
          !row.obligationDecision &&
          (await readFirestoreEmailBillStatus(this.store, agentId, bill, now)).kind !== 'due'
        )
          continue;
        if (practiceChangeFromMail(row)) {
          const prior = await this.store
            .collection('proactiveMoments')
            .where('agentId', '==', agentId)
            .where('momentKey', '==', `mail-action:${row.channelMessageId}`)
            .limit(1)
            .get();
          if (prior.docs.some((moment) => moment.get('kind') === 'practice-change')) continue;
        }
        rows.push({
          fromEmail: row.fromEmail,
          fromName: row.fromName ?? null,
          subject: row.subject,
          category: row.category,
          importance: Number(row.importance) || 0,
          dates: row.dates,
          channelMessageId: row.channelMessageId,
          authenticated: row.authenticated === true,
          createdAt: row.createdAt,
        });
      }
      if (page.size < PAGE) break;
      cursor = page.docs[page.docs.length - 1];
    }
    return rows
      .slice(0, MAIL_SCAN_LIMIT)
      .sort((a, b) => b.importance - a.importance || b.createdAt.getTime() - a.createdAt.getTime())
      .map(({ createdAt: _createdAt, ...row }) => row);
  }

  private async attention(agentId: string, since: Date, limit: number) {
    const snapshot = await this.store
      .collection('tasks')
      .where('agentId', '==', agentId)
      .where('status', '==', 'needs_attention')
      .where('updatedAt', '>=', since)
      .orderBy('updatedAt', 'desc')
      .limit(ATTENTION_SCAN)
      .get();
    return snapshot.docs
      .flatMap((doc) => {
        const row = owned<Records['tasks']>(doc, agentId);
        return row && !row.archivedAt
          ? [{ title: row.title ?? null, progress: row.progress ?? '' }]
          : [];
      })
      .slice(0, limit);
  }

  private async pending(agentId: string, now: Date, limit: number) {
    const rows: Array<{ shortCode: string; summary: string }> = [];
    let scanned = 0;
    let cursor: QueryDocumentSnapshot | undefined;
    while (rows.length < limit) {
      let query = this.store
        .collection('approvals')
        .where('status', '==', 'pending')
        .where('expiresAt', '>', now)
        .orderBy('expiresAt', 'asc')
        .orderBy('id', 'asc')
        .limit(PAGE);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      const approvals = page.docs.flatMap((doc) => {
        const row = decodeRecord<Records['approvals']>(doc.data());
        return typeof row.id === 'string' && documentKey(row.id) === doc.id ? [row] : [];
      });
      const tasks = approvals.length
        ? await this.store.db.getAll(
            ...approvals.map((approval) => this.store.doc('tasks', approval.taskId)),
          )
        : [];
      approvals.forEach((approval, i) => {
        const task = tasks[i];
        if (
          rows.length < limit &&
          task?.exists &&
          task.get('agentId') === agentId &&
          !isHouseholdHandoffTask(task.get('trigger')) &&
          !task.get('archivedAt')
        )
          rows.push({ shortCode: approval.shortCode, summary: approval.summary });
      });
      scanned += page.size;
      if (page.size < PAGE) break;
      if (scanned >= APPROVAL_SCAN_LIMIT) throw new Error('Pending approval scan exceeded bound');
      cursor = page.docs[page.docs.length - 1];
    }
    return rows;
  }

  private async goalDeltas(agentId: string, since: Date, limit: number) {
    const snapshot = await this.store
      .collection('goals')
      .where('agentId', '==', agentId)
      .where('updatedAt', '>=', since)
      .orderBy('updatedAt', 'desc')
      .limit(limit)
      .get();
    return snapshot.docs.flatMap((doc) => {
      const row = owned<Records['goals']>(doc, agentId);
      return row && row.updatedAt instanceof Date
        ? [
            {
              title: row.title,
              status: row.status,
              nextAction: row.nextAction ?? '',
              updatedAt: row.updatedAt,
            },
          ]
        : [];
    });
  }

  private async watchHits(agentId: string, since: Date, limit: number) {
    const snapshot = await this.store
      .collection('watchFires')
      .where('agentId', '==', agentId)
      .where('createdAt', '>=', since)
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();
    const fires = snapshot.docs.flatMap((doc) => {
      const row = owned<Records['watchFires']>(doc, agentId);
      return row ? [row] : [];
    });
    if (fires.length === 0) return [];
    const watches = await this.store.db.getAll(
      ...fires.map((fire) => this.store.doc('watches', fire.watchId)),
    );
    return fires.flatMap((fire, i) => {
      const watch = watches[i];
      return watch?.exists && watch.get('agentId') === agentId
        ? [{ name: String(watch.get('name')), summary: fire.summary }]
        : [];
    });
  }
}
