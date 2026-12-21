import {
  assertPostgresInstallationOwner,
  calendarEventSnapshots,
  createPostgresPulseAdmissionRepository,
  type Db,
  emailBookingOccurrences,
  emailIngest,
  maintenanceCursors,
  proactiveMoments,
} from '@assistant/db';
import {
  decodeRecord,
  documentKey,
  FirestorePulseRepository,
  type InstallationStore,
} from '@assistant/firestore';
import type { OwnerNotifier } from '@assistant/modules';
import {
  type CalendarRecoveryObservation,
  type CatchUpCandidateCounts,
  calendarRecoveryCursor,
  calendarRecoveryFact,
  calendarRecoveryHash,
  catchUpCandidateWitness,
  catchUpDigestLimit,
  catchUpNoAdditionalMail,
  emailIngestReadable,
  handledRecoveryMail,
  type PulseRepository,
  parseCalendarRecovery,
  type Records,
  type RecoveryMailSource,
  recoveryNoModelDispatchWitness,
  scoreEligibleMoment,
  WATCHDOG_OUTAGE_TEXT,
  watchdogFeedbackCard,
} from '@assistant/persistence';
import { publicCardText } from '@assistant/persistence/card-privacy';
import { and, desc, eq, gt, inArray, lte } from 'drizzle-orm';
import type { SweepRecovery } from './sweep-heartbeat.js';
import type { WatchdogEpisode } from './watchdog-episode.js';

const SOURCE_LIMIT = 500;
const MIN_IMPORTANCE = 4;

type Mail = Records['emailIngest'];
type Booking = Records['emailBookingOccurrences'];
type Admission = ReturnType<typeof createPostgresPulseAdmissionRepository>;

function inGap(at: Date | null, recovery: SweepRecovery): at is Date {
  return at instanceof Date && at.getTime() > recovery.fromMs && at.getTime() <= recovery.toMs;
}

function eligibleMail(mail: Mail[], recovery: SweepRecovery) {
  return mail.filter(
    (row): row is Mail & { providerReceivedAt: Date } =>
      row.authenticated === true &&
      emailIngestReadable(row) &&
      inGap(row.providerReceivedAt, recovery),
  );
}

type CalendarDigestEvidence = {
  covered: boolean;
  changes: Array<CalendarRecoveryObservation & { title?: string; alreadyDelivered: boolean }>;
};
const unavailableCalendar: CalendarDigestEvidence = { covered: false, changes: [] };

function safeLabel(raw: string, codes: string[] = []): string | undefined {
  return publicCardText(raw.replace(/\s+/g, ' ').trim(), codes)
    ?.replace(/https?:\/\/[^\s<>]+/gi, '[link hidden]')
    .slice(0, 160);
}

function bookingFacts(booking: Booking): string[] {
  if (!Array.isArray(booking.dates)) return [];
  const kind = booking.lifecycle === 'cancelled' ? 'cancelled' : 'moved';
  return booking.dates.flatMap((date) => {
    if (
      !date ||
      typeof date.what !== 'string' ||
      typeof date.iso !== 'string' ||
      !['event_start', ...(kind === 'cancelled' ? ['previous_event_start'] : [])].includes(
        date.dateRole,
      )
    )
      return [];
    const fact = calendarRecoveryFact(kind, date.what, date.iso);
    return fact ? [fact] : [];
  });
}

function composeSweepRecovery(
  recovery: SweepRecovery,
  mail: Mail[],
  bookings: Booking[],
  calendar: CalendarDigestEvidence,
  reportedMailKeys: ReadonlySet<string>,
) {
  const changed = new Map(
    bookings
      .filter(
        (booking) =>
          booking.sourceAuthenticated === true &&
          inGap(booking.sourceReceivedAt, recovery) &&
          ['cancelled', 'rescheduled'].includes(booking.lifecycle),
      )
      .map((booking) => [booking.sourceChannelMessageId, booking]),
  );
  const calendarFactCounts = new Map<string, number>();
  for (const change of calendar.changes) {
    if (change.matchingFact)
      calendarFactCounts.set(
        change.matchingFact,
        (calendarFactCounts.get(change.matchingFact) ?? 0) + 1,
      );
  }
  // Recovery has no future deadline. Evidence nearer the end of the fixed
  // outage window takes precedence, even if publication itself is retried later.
  const score = (observedAt: number, confidence: number, importance = 1) =>
    scoreEligibleMoment('catch-up', {
      urgency:
        importance *
        (0.5 + 0.5 * ((observedAt - recovery.fromMs) / (recovery.toMs - recovery.fromMs))),
      confidence,
      novelty: 1, // Previously delivered evidence is filtered before ranking.
      preference: 1, // Recovery has no separate item preference.
    });
  type Candidate = { key: string; score: number; line: string } & (
    | { source: 'calendar' }
    | { source: 'mail'; thread: string; ordinary?: RecoveryMailSource }
  );
  const counts: CatchUpCandidateCounts = {
    candidates: 0,
    saved: 0,
    alreadyReported: calendar.changes.filter((change) => change.alreadyDelivered).length,
    calendarOverlap: 0,
    sameMailThread: 0,
    digestLimit: 0,
  };
  const candidates: Candidate[] = calendar.changes
    .filter((change) => !change.alreadyDelivered)
    .map((change) => ({
      source: 'calendar',
      key: change.moment,
      score: score(change.observedAt, 1),
      line: `- ${change.kind === 'cancelled' ? 'Calendar cancellation' : 'Calendar move'} · ${safeLabel(change.title ?? '') || 'Calendar event'}`,
    }));
  for (const row of eligibleMail(mail, recovery)) {
    const booking = changed.get(row.channelMessageId);
    const ordinary = !booking && !row.securityIncidentId;
    if (ordinary && handledRecoveryMail(row.obligationStatus)) continue;
    const importance = Number(row.importance);
    const receipt = `mail-action:${row.channelMessageId}`;
    const facts = booking ? [...new Set(bookingFacts(booking))] : [];
    if ((!booking && !(importance >= MIN_IMPORTANCE)) || typeof row.subject !== 'string') continue;
    const dates = (Array.isArray(row.dates) ? row.dates : []) as Array<{
      bookingIdentity?: unknown;
    } | null>;
    const codes = dates.flatMap((date) =>
      typeof date?.bookingIdentity === 'string' && date.bookingIdentity.length >= 3
        ? [date.bookingIdentity]
        : [],
    );
    const raw = row.subject.replace(/\s+/g, ' ').trim();
    // Use each exact subject spelling for known booking codes before the shared
    // card redactor runs. Provider casing can differ from the extracted value.
    const subjectCodes = codes.flatMap((code) => {
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return raw.match(new RegExp(escaped, 'gi')) ?? [];
    });
    const subject = safeLabel(raw, subjectCodes);
    if (!subject) continue;
    if (facts.length === 1 && facts[0] && calendarFactCounts.get(facts[0]) === 1) {
      counts.calendarOverlap++;
      continue;
    }
    if (ordinary && reportedMailKeys.has(receipt)) {
      counts.alreadyReported++;
      continue;
    }
    const lifecycle = booking?.lifecycle;
    const label =
      lifecycle === 'cancelled'
        ? 'Booking cancellation'
        : lifecycle === 'rescheduled'
          ? 'Booking rescheduled'
          : 'Important mail';
    candidates.push({
      source: 'mail',
      key: row.channelMessageId,
      thread: row.providerThreadId ?? row.channelMessageId,
      ...(ordinary ? { ordinary: { id: row.id, channelMessageId: row.channelMessageId } } : {}),
      // An authenticated booking confirms a change. Mail importance alone is
      // weaker evidence of impact, even when the sender is authenticated.
      score: booking
        ? score(row.providerReceivedAt.getTime(), 1)
        : score(row.providerReceivedAt.getTime(), 0.75, Math.min(importance / 5, 1)),
      line: `- ${label} · ${subject}`,
    });
  }

  const seenThreads = new Set<string>();
  const recoveryMailSources: RecoveryMailSource[] = [];
  const calendarLines: string[] = [];
  const lines: string[] = [];
  candidates.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  counts.candidates = candidates.length + counts.alreadyReported + counts.calendarOverlap;
  for (const candidate of candidates) {
    if (candidate.source === 'mail') {
      if (seenThreads.has(candidate.thread)) {
        counts.sameMailThread++;
        continue;
      }
      seenThreads.add(candidate.thread);
    }
    if (counts.saved === catchUpDigestLimit) {
      counts.digestLimit++;
      continue;
    }
    counts.saved++;
    if (candidate.source === 'calendar') {
      calendarLines.push(candidate.line);
    } else {
      lines.push(candidate.line);
      if (candidate.ordinary) recoveryMailSources.push(candidate.ordinary);
    }
  }
  const text = [
    'While I was away',
    `Scheduled checks resumed after a gap of ${Math.round((recovery.toMs - recovery.fromMs) / 60_000)} minutes.`,
    ...(calendarLines.length
      ? ['Confirmed changes in the Calendar observations for the gap:', ...calendarLines]
      : []),
    ...(!calendar.covered
      ? ['No complete Calendar read was recorded during this gap.']
      : calendarLines.length
        ? []
        : [
            'The Calendar observations I checked showed no additional confirmed changes to report.',
          ]),
    ...(lines.length || !calendarLines.length
      ? ['From the authenticated mail available for that period:']
      : []),
    ...(lines.length ? lines : calendarLines.length ? [] : [catchUpNoAdditionalMail]),
  ].join('\n');
  return { text, recoveryMailSources, counts };
}

async function readCalendarRecovery(
  agentId: string,
  recovery: SweepRecovery,
  fence: string | null,
  pulse: Pick<PulseRepository, 'calendarSnapshot' | 'momentKeys'>,
  raw: () => Promise<unknown>,
): Promise<CalendarDigestEvidence> {
  try {
    const history = parseCalendarRecovery(await raw(), fence);
    if (!history) return unavailableCalendar;
    const during = (stamp: number) => stamp > recovery.fromMs && stamp <= recovery.toMs;
    const covered = history.reads.some(during);
    const observed = history.observations.filter((item) => during(item.observedAt));
    if (!observed.length) return { covered, changes: [] };
    const [snapshots, cancelled, moved] = await Promise.all([
      pulse.calendarSnapshot(agentId),
      pulse.momentKeys(agentId, 'calendar-cancelled'),
      pulse.momentKeys(agentId, 'calendar-moved'),
    ]);
    const alreadyDelivered = new Set(
      [...cancelled, ...moved].map((key) => calendarRecoveryHash(key)),
    );
    const titles = new Map(
      snapshots.map((row) => [calendarRecoveryHash(row.calendarId, row.eventId), row.summary]),
    );
    return {
      covered,
      changes: observed.map((item) => ({
        ...item,
        title: titles.get(item.event),
        alreadyDelivered:
          alreadyDelivered.has(item.moment) ||
          (item.legacyMoment !== undefined && alreadyDelivered.has(item.legacyMoment)),
      })),
    };
  } catch {
    console.error('sweep recovery: stored Calendar coverage unavailable');
    return unavailableCalendar;
  }
}

async function publishRecovery(
  admission: Admission,
  agentId: string,
  recovery: SweepRecovery,
  now: Date,
  notify: OwnerNotifier['notifyOwner'] | undefined,
  load: (
    fence: string | null,
  ) => Promise<{ mail: Mail[]; bookings: Booking[]; calendar: CalendarDigestEvidence }>,
  reportedMail: (keys: string[]) => Promise<string[]>,
  recordCounts = false,
) {
  const observationFence = await admission.observationFence(agentId);
  const key = `sweep-recovery:${recovery.fromMs}`;
  const attempt = async () => {
    const { mail, bookings, calendar } = await load(observationFence);
    const candidateKeys = [
      ...new Set(
        eligibleMail(mail, recovery)
          .filter(
            (row) =>
              Number(row.importance) >= MIN_IMPORTANCE &&
              !row.securityIncidentId &&
              !handledRecoveryMail(row.obligationStatus),
          )
          .map((row) => `mail-action:${row.channelMessageId}`),
      ),
    ];
    const previous = new Set(candidateKeys.length ? await reportedMail(candidateKeys) : []);
    const { text, recoveryMailSources, counts } = composeSweepRecovery(
      recovery,
      mail,
      bookings,
      calendar,
      previous,
    );
    return admission.admitNotice({
      agentId,
      now,
      observationFence,
      pacing: { gapSince: now, windowSince: now, dailyCap: 0 },
      moment: { kind: 'sweep-recovery', key, summary: 'Scheduled checks resumed' },
      recoveryMailSources,
      notice: {
        text,
        extraParts: [
          {
            type: 'data-card',
            data: {
              kind: 'proactive-alert',
              id: key,
              category: 'activity',
              urgencyLabel: 'Catch-up',
              pulseRatingAvailable: true,
              title: 'Scheduled checks resumed',
              accompaniesProse: true,
              summary: calendar.covered
                ? 'See the saved changes and important mail from the gap.'
                : 'Calendar coverage was incomplete during the gap.',
            },
          },
          recoveryNoModelDispatchWitness('sweep-recovery', key),
          ...(recordCounts && counts.candidates ? [catchUpCandidateWitness(key, now, counts)] : []),
        ],
      },
    });
  };
  const first = await attempt();
  // A reply or a concurrent Pulse can land before admission. Reread once under the same privacy fence.
  const result = first.status === 'stale-source' ? await attempt() : first;
  if (result.status === 'persisted') {
    await notify?.({
      text: 'Scheduled checks resumed. Your catch-up is ready in chat.',
      conversationId: result.conversationId,
      urgency: 'ambient',
      deliveryKey: key,
      // Recovery already uses Pulse's saved notice admission and read-only Review card.
      savedMessageTarget: {
        kind: 'pulse-review',
        agentId,
        conversationId: result.conversationId,
        messageId: result.messageId,
      },
    });
  }
  if (result.status !== 'persisted' && result.status !== 'already-said')
    throw new Error('Unexpected recovery notice admission result');
  return result;
}

export async function publishPostgresSweepRecovery(
  db: Db,
  recovery: SweepRecovery,
  now: Date,
  notify?: OwnerNotifier['notifyOwner'],
) {
  const agentId = await assertPostgresInstallationOwner(db);
  return publishRecovery(
    createPostgresPulseAdmissionRepository(db),
    agentId,
    recovery,
    now,
    notify,
    async (fence) => {
      const calendarRead = readCalendarRecovery(
        agentId,
        recovery,
        fence,
        {
          calendarSnapshot: (ownerId) =>
            db
              .select()
              .from(calendarEventSnapshots)
              .where(eq(calendarEventSnapshots.agentId, ownerId)),
          momentKeys: async (ownerId, kind) =>
            (
              await db
                .select({ key: proactiveMoments.momentKey })
                .from(proactiveMoments)
                .where(and(eq(proactiveMoments.agentId, ownerId), eq(proactiveMoments.kind, kind)))
            ).map((row) => row.key),
        },
        async () => {
          const [row] = await db
            .select()
            .from(maintenanceCursors)
            .where(eq(maintenanceCursors.name, calendarRecoveryCursor(agentId)));
          return row?.cursor;
        },
      );
      const mail = await db
        .select()
        .from(emailIngest)
        .where(
          and(
            eq(emailIngest.agentId, agentId),
            gt(emailIngest.providerReceivedAt, new Date(recovery.fromMs)),
            lte(emailIngest.providerReceivedAt, new Date(recovery.toMs)),
          ),
        )
        .orderBy(desc(emailIngest.providerReceivedAt))
        .limit(SOURCE_LIMIT);
      const sourceIds = eligibleMail(mail, recovery).map((row) => row.channelMessageId);
      const bookings = sourceIds.length
        ? await db
            .select()
            .from(emailBookingOccurrences)
            .where(
              and(
                eq(emailBookingOccurrences.agentId, agentId),
                inArray(emailBookingOccurrences.sourceChannelMessageId, sourceIds),
              ),
            )
        : [];
      return { mail, bookings, calendar: await calendarRead };
    },
    async (keys) =>
      (
        await db
          .select({ key: proactiveMoments.momentKey })
          .from(proactiveMoments)
          .where(
            and(eq(proactiveMoments.agentId, agentId), inArray(proactiveMoments.momentKey, keys)),
          )
      ).map(({ key }) => key),
  );
}

export function publishFirestoreSweepRecovery(
  store: InstallationStore,
  agentId: string,
  recovery: SweepRecovery,
  now: Date,
  notify?: OwnerNotifier['notifyOwner'],
) {
  const pulse = new FirestorePulseRepository(store);
  return publishRecovery(
    pulse,
    agentId,
    recovery,
    now,
    notify,
    async (fence) => {
      const calendarRead = readCalendarRecovery(agentId, recovery, fence, pulse, async () =>
        (await store.doc('maintenanceCursors', calendarRecoveryCursor(agentId)).get()).get(
          'cursor',
        ),
      );
      const snapshot = await store
        .collection('emailIngest')
        .where('agentId', '==', agentId)
        .where('providerReceivedAt', '>', new Date(recovery.fromMs))
        .where('providerReceivedAt', '<=', new Date(recovery.toMs))
        .orderBy('providerReceivedAt', 'desc')
        .limit(SOURCE_LIMIT)
        .get();
      const mail = snapshot.docs.flatMap((doc) => {
        const row = decodeRecord<Mail>(doc.data());
        return row.agentId === agentId &&
          typeof row.id === 'string' &&
          documentKey(row.id) === doc.id
          ? [row]
          : [];
      });
      const candidates = eligibleMail(mail, recovery);
      const sourceIds = [...new Set(candidates.map((row) => row.channelMessageId))];
      const bookings: Booking[] = [];
      // Firestore accepts up to 30 values per 'in' query.
      for (let offset = 0; offset < sourceIds.length; offset += 30) {
        const rows = await store
          .collection('emailBookingOccurrences')
          .where('agentId', '==', agentId)
          .where('sourceChannelMessageId', 'in', sourceIds.slice(offset, offset + 30))
          .get();
        for (const doc of rows.docs) {
          const row = decodeRecord<Booking>(doc.data());
          if (
            row.agentId === agentId &&
            typeof row.id === 'string' &&
            documentKey(row.id) === doc.id
          )
            bookings.push(row);
        }
      }
      return { mail, bookings, calendar: await calendarRead };
    },
    async (keys) => (await pulse.rankingState(agentId, keys)).saidKeys,
    true,
  );
}

export async function publishSweepOutage(
  admission: Admission,
  agentId: string,
  episode: WatchdogEpisode,
  notify: (input: {
    text: string;
    conversationId: null;
    urgency: 'interrupt';
    purpose: 'watchdog-outage';
    deliveryKey: string;
  }) => Promise<unknown>,
  now = new Date(),
) {
  const { key, reason } = episode;
  const text = WATCHDOG_OUTAGE_TEXT[reason];
  const observationFence = await admission.observationFence(agentId);
  const result = await admission.admitNotice({
    agentId,
    now,
    observationFence,
    pacing: { gapSince: now, windowSince: now, dailyCap: 0 },
    moment: { kind: 'watchdog-outage', key, summary: text },
    notice: {
      text,
      extraParts: [
        watchdogFeedbackCard(key, reason),
        recoveryNoModelDispatchWitness('watchdog-outage', key),
      ],
    },
  });
  if (result.status === 'persisted' || result.status === 'already-said') {
    // Persisted notices can outlive a crash before the first push attempt.
    // The per-device outbox claims this stable key and handles safe retries.
    await notify({
      text,
      conversationId: null,
      urgency: 'interrupt',
      purpose: 'watchdog-outage',
      deliveryKey: key,
    });
  }
  return result.status;
}
