import type {
  MailHealthCounts,
  MailHealthWindow,
  ProactiveHealthCounts,
  ProactiveHealthRepository,
  ReadPulseDeliveryClaims,
  ReadPulsePhoneHoldClaims,
} from '@assistant/persistence';
import {
  CONFIRMED_MAIL_SCORE_OUTCOMES,
  curiosityNudgePingId,
  eligibleEmailExtraction,
  emailIngestReadable,
  isPingSuppression,
  type MailAdmissionStage,
  mailExtractionWindowState,
  PENDING_MAIL_ADMISSION_STAGES,
  type Records,
} from '@assistant/persistence';
import type { QueryDocumentSnapshot } from '@google-cloud/firestore';
import { FirestoreDeviceTokenRepository } from './device-tokens.js';
import type { FirestoreProactivePing } from './nudge-policy.js';
import { firestoreCuriosityPublications } from './pulse-deliveries.js';
import { savedReminderPublication } from './reminder-cost-publications.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

const MAIL_SCAN_LIMIT = 10_000;
const MAIL_HEALTH_FIELDS = [
  'id',
  'agentId',
  'createdAt',
  'pipelineStage',
  'ingestMode',
  'authenticated',
  'admittedSourceId',
  'admittedSourceKind',
  'messagePersisted',
  'scoreStatus',
  'scoreOutcome',
  'category',
  'importance',
  'extractedAt',
];

/** The proactive-health counts on Firestore, through aggregation queries. */
export class FirestoreProactiveHealthRepository implements ProactiveHealthRepository {
  readonly kind = 'proactive-health-repository' as const;
  private readonly devices: FirestoreDeviceTokenRepository;

  constructor(readonly store: InstallationStore) {
    this.devices = new FirestoreDeviceTokenRepository(store);
  }

  async counts(agentId: string, window: MailHealthWindow): Promise<ProactiveHealthCounts> {
    const [
      {
        mailStalledAdmissionByStage: _stageCounts,
        mailFreshIntake7d: _fresh,
        mailIntakeNeedsReview7d: _review,
        ...mailCounts
      },
      moments,
      deliveredPings,
      heldPings,
      devices,
    ] = await Promise.all([
      this.mailCounts(agentId, window),
      this.store
        .collection('proactiveMoments')
        .where('agentId', '==', agentId)
        .where('deliveredAt', '>=', window.since24h)
        .count()
        .get(),
      this.store
        .collection('proactivePings')
        .where('agentId', '==', agentId)
        .where('delivered', '==', true)
        .where('createdAt', '>=', window.since24h)
        .count()
        .get(),
      this.store
        .collection('proactivePings')
        .where('agentId', '==', agentId)
        .where('delivered', '==', false)
        .where('createdAt', '>=', window.since24h)
        .count()
        .get(),
      this.devices.listActive(agentId),
    ]);
    return {
      ...mailCounts,
      momentsDelivered24h: moments.data().count,
      pingsDelivered24h: deliveredPings.data().count,
      pingsHeld24h: heldPings.data().count,
      pushDevices: devices.length,
    };
  }

  async mailCounts(agentId: string, window: MailHealthWindow): Promise<MailHealthCounts> {
    let mailReceived7d = 0;
    let mailProcessed7d = 0;
    let mailPendingOver6h7d = 0;
    let mailAwaitingAdmissionOver6h7d = 0;
    let mailFreshIntake7d = 0;
    let mailIntakeNeedsReview7d = 0;
    const mailStalledAdmissionByStage: MailHealthCounts['mailStalledAdmissionByStage'] = {};
    const admissionStages = new Set<string>(PENDING_MAIL_ADMISSION_STAGES);
    const until = window.until ?? new Date(window.since24h.getTime() + 24 * 3600_000);
    let mailEligibleIntake24h = 0;
    let mailExtractionCompleted24h = 0;
    let eligiblePastGrace = 0;
    let extractionEvidenceMissing = false;
    let completedFromIntake = 0;
    let mailUnconfirmedScores7d = 0;
    let mailScored24h = 0;
    let mailScored7d = 0;
    let lastMailAt: Date | null = null;
    let cursor: QueryDocumentSnapshot | undefined;
    let scanned = 0;
    while (scanned < MAIL_SCAN_LIMIT) {
      let query = this.store
        .collection('emailIngest')
        .where('agentId', '==', agentId)
        .where('createdAt', '>=', window.since7d)
        .where('createdAt', '<=', until)
        .orderBy('createdAt', 'desc')
        .select(...MAIL_HEALTH_FIELDS)
        .limit(Math.min(250, MAIL_SCAN_LIMIT - scanned));
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      for (const doc of page.docs) {
        const row = decodeRecord<Partial<Records['emailIngest']>>(doc.data());
        if (
          typeof row.id !== 'string' ||
          documentKey(row.id) !== doc.id ||
          row.agentId !== agentId ||
          !(row.createdAt instanceof Date)
        )
          continue;
        mailReceived7d += 1;
        if (!emailIngestReadable(row)) {
          if (row.pipelineStage === 'needs_attention') {
            mailIntakeNeedsReview7d += 1;
          } else if (row.pipelineStage && admissionStages.has(row.pipelineStage)) {
            if (row.createdAt < window.since6h) {
              mailAwaitingAdmissionOver6h7d += 1;
              const stage = row.pipelineStage as MailAdmissionStage;
              mailStalledAdmissionByStage[stage] = (mailStalledAdmissionByStage[stage] ?? 0) + 1;
            } else {
              mailFreshIntake7d += 1;
            }
          }
          continue;
        }
        const recent = row.createdAt >= window.since24h;
        if (
          row.scoreStatus === 'prepared' &&
          CONFIRMED_MAIL_SCORE_OUTCOMES.some((outcome) => outcome === row.scoreOutcome)
        ) {
          mailScored7d += 1;
          if (recent) mailScored24h += 1;
        } else {
          // A fallback can be read and extracted without establishing that scoring succeeded.
          mailUnconfirmedScores7d += 1;
        }
        const eligible = eligibleEmailExtraction(row);
        // A later extraction does not clear a backlog at the observation time.
        const { extractedAt } = row;
        const ordered = extractedAt instanceof Date && extractedAt >= row.createdAt;
        const pending =
          extractedAt === null || (extractedAt instanceof Date && extractedAt > until);
        const pastGrace = row.createdAt < window.since6h;
        if (eligible && recent) {
          mailEligibleIntake24h += 1;
          if (pending && pastGrace) eligiblePastGrace += 1;
          if (extractedAt !== null && !ordered) extractionEvidenceMissing = true;
        }
        if (ordered && extractedAt <= until) {
          mailProcessed7d += 1;
          if (eligible && extractedAt >= window.since24h) {
            mailExtractionCompleted24h += 1;
            if (recent) completedFromIntake += 1;
          }
        } else if (eligible && pending && pastGrace) {
          mailPendingOver6h7d += 1;
        }
        if (lastMailAt === null || row.createdAt > lastMailAt) lastMailAt = row.createdAt;
      }
      scanned += page.size;
      if (page.size < 250) break;
      cursor = page.docs[page.docs.length - 1];
    }
    if (scanned >= MAIL_SCAN_LIMIT)
      throw new Error('Proactive health mail scan exceeded its bounded window');
    const olderCompletions = await this.countOlderCompletions(agentId, window, until);
    const completed =
      extractionEvidenceMissing || olderCompletions === null
        ? null
        : mailExtractionCompleted24h + olderCompletions;
    return {
      mailEligibleIntake24h,
      mailExtractionCompleted24h: completed,
      mailExtraction24hState: mailExtractionWindowState(
        mailEligibleIntake24h,
        completed === null ? null : completedFromIntake,
        eligiblePastGrace,
      ),
      mailReceived7d,
      mailProcessed7d,
      mailPendingOver6h7d,
      mailAwaitingAdmissionOver6h7d,
      mailStalledAdmissionByStage,
      mailFreshIntake7d,
      mailIntakeNeedsReview7d,
      mailScored24h,
      mailScored7d,
      mailUnconfirmedScores7d,
      lastMailAt,
    };
  }

  /** Recent completions of older mail are outside the existing arrival scan. */
  private async countOlderCompletions(
    agentId: string,
    window: MailHealthWindow,
    until: Date,
  ): Promise<number | null> {
    const query = this.store
      .collection('emailIngest')
      .where('agentId', '==', agentId)
      .where('extractedAt', '>=', window.since24h)
      .where('extractedAt', '<=', until)
      .where('createdAt', '<', window.since7d)
      .orderBy('extractedAt')
      .orderBy('createdAt')
      .select(...MAIL_HEALTH_FIELDS);
    let cursor: QueryDocumentSnapshot | undefined;
    let scanned = 0;
    let count = 0;
    do {
      const page = await (cursor ? query.startAfter(cursor) : query).limit(250).get();
      for (const doc of page.docs) {
        const row = decodeRecord<Partial<Records['emailIngest']>>(doc.data());
        if (!row.id || documentKey(row.id) !== doc.id || row.agentId !== agentId) return null;
        if (emailIngestReadable(row) && eligibleEmailExtraction(row)) count += 1;
      }
      if (page.size < 250) return count;
      scanned += page.size;
      cursor = page.docs.at(-1);
    } while (scanned < MAIL_SCAN_LIMIT);
    return null;
  }
}

export function firestorePulseDeliveryClaims(store: InstallationStore): ReadPulseDeliveryClaims {
  return async ({ agentId, since, until, limit }) => {
    const claims = await store
      .collection('proactiveMoments')
      .where('agentId', '==', agentId)
      .where('deliveredAt', '>=', since)
      .where('deliveredAt', '<', until)
      .select('momentKey', 'kind')
      .limit(limit)
      .get();
    return claims.docs.map((claim) => ({
      momentKey: claim.get('momentKey'),
      kind: claim.get('kind'),
    }));
  };
}

export function firestorePulsePhoneHoldClaims(store: InstallationStore): ReadPulsePhoneHoldClaims {
  return async ({ agentId, since, until, limit }) =>
    store.db.runTransaction(
      async (tx) => {
        const receipts = await tx.get(
          store
            .collection('proactivePings')
            .where('agentId', '==', agentId)
            .where('delivered', '==', false)
            .where('createdAt', '>=', since)
            .where('createdAt', '<', until)
            .select('createdAt', 'reason', 'pulseMomentId', 'channel', 'reminderReceiptId')
            .limit(limit),
        );
        const rows = receipts.docs.map((doc) => ({
          ...decodeRecord<
            Pick<
              FirestoreProactivePing,
              'createdAt' | 'reason' | 'pulseMomentId' | 'channel' | 'reminderReceiptId'
            >
          >(doc.data()),
          id: doc.id,
        }));
        const overflow = rows.length >= limit;
        const ids = overflow
          ? []
          : [
              ...new Set(
                rows
                  .filter((row) => isPingSuppression(row.reason))
                  .map((row) => row.pulseMomentId)
                  .filter((id): id is string => typeof id === 'string' && id.length > 0),
              ),
            ];
        const moments = new Map<string, { momentKey: string; kind: string }>();
        if (ids.length) {
          const claims = await tx.getAll(...ids.map((id) => store.doc('proactiveMoments', id)), {
            fieldMask: ['id', 'agentId', 'momentKey', 'kind'],
          });
          for (const claim of claims) {
            const moment = claim.data();
            if (
              typeof moment?.id === 'string' &&
              claim.id === documentKey(moment.id) &&
              moment.agentId === agentId
            ) {
              moments.set(moment.id, { momentKey: moment.momentKey, kind: moment.kind });
            }
          }
        }

        const curiosity =
          !overflow && rows.some(({ channel }) => channel?.startsWith('curiosity-nudge:'))
            ? await firestoreCuriosityPublications(tx, store, agentId, since, until)
            : [];
        const byPolicy = new Map(
          curiosity.map(({ policyId, momentKey, kind }) => [
            documentKey(policyId),
            { momentKey, kind },
          ]),
        );
        const reminderIds = [
          ...new Set(
            rows.flatMap(({ reminderReceiptId }) =>
              typeof reminderReceiptId === 'string' && /^[a-f0-9]{64}$/.test(reminderReceiptId)
                ? [reminderReceiptId]
                : [],
            ),
          ),
        ];
        const reminders = new Map<string, { momentKey: string; kind: string }>();
        if (!overflow && reminderIds.length) {
          const saved = await tx.getAll(
            ...reminderIds.map((id) => store.doc('reminderDeliveries', id)),
          );
          await Promise.all(
            saved.map(async (receipt) => {
              const saved = await savedReminderPublication(tx, store, agentId, receipt);
              if (saved) {
                const { publicationKey: momentKey, kind } = saved.publication;
                reminders.set(receipt.id, { momentKey, kind });
              }
            }),
          );
        }
        return rows.flatMap(
          ({ id, createdAt, reason, pulseMomentId, channel, reminderReceiptId }) => {
            const reminder =
              typeof reminderReceiptId === 'string' && /^[a-f0-9]{64}$/.test(reminderReceiptId)
                ? reminders.get(documentKey(reminderReceiptId))
                : undefined;
            if (reminderReceiptId != null && !overflow && !reminder) return [];
            const moment =
              reminder ||
              (pulseMomentId && moments.get(pulseMomentId)) ||
              (channel?.startsWith('curiosity-nudge:') &&
              documentKey(curiosityNudgePingId(agentId, channel)) === id
                ? (byPolicy.get(id) ?? null)
                : null);
            return [{ id, createdAt, reason, moment }];
          },
        );
      },
      { readOnly: true },
    );
}
