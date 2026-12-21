import { randomUUID } from 'node:crypto';
import {
  dismissPulseCard,
  getChatConversationView,
  pulseCardRating,
} from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import {
  assertPostgresInstallationOwner,
  calendarEventSnapshots,
  createPostgresApplicationChatPersistence,
  createPostgresNotificationOutboxRepository,
  createPostgresNudgePolicyRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresPulseCardRatingRepository,
  emailBookingOccurrences,
  emailIngest,
  messages,
  postgresPulseCardRatings,
  postgresRecoveryCostPublications,
  proactiveMoments,
  recordPostgresCalendarRecovery,
} from '@assistant/db';
import {
  FirestoreApplicationChatPersistence,
  FirestoreNotificationOutboxRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  firestorePulseCardRatings,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import type { OwnerNotifier } from '@assistant/modules';
import {
  type ApplicationChatPersistence,
  type CalendarRecoveryObservation,
  calendarRecoveryFact,
  calendarRecoveryHash,
  catchUpCandidateWitness,
  isPulseRatingCard,
  isRecoveryPublicationKind,
  type NotificationOutboxRepository,
  type NudgePolicyRepository,
  notificationDeliveryKey,
  type PulseCardRatingRepository,
  type PulseRepository,
  pulseNoticeMessageId,
  type ReadPulseCardRatings,
  type RecoveryCostPublication,
  type RecoveryMailSource,
  sendNotificationOutboxLeg,
  WATCHDOG_OUTAGE_TEXT,
  watchdogFeedbackCard,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { capturePush, replayAmbientSleepAdmission } from './capture-push.fixture.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import {
  acknowledgeFirestoreSweepRecovery,
  acknowledgePostgresSweepRecovery,
  readFirestoreSweepHealth,
  readPostgresSweepHealth,
  recordFirestoreSweepHeartbeat,
  recordPostgresSweepHeartbeat,
  type SweepRecovery,
} from './sweep-heartbeat.js';
import {
  publishFirestoreSweepRecovery,
  publishPostgresSweepRecovery,
  publishSweepOutage,
} from './sweep-recovery.js';

import {
  recordFirestoreWatchdogEpisode,
  recordPostgresWatchdogEpisode,
  type WatchdogEpisode,
  type WatchdogObservation,
  watchdogObservation,
} from './watchdog-episode.js';

const start = new Date('2026-11-18T08:00:00Z');
const end = new Date('2026-11-18T11:00:00Z');
const between = new Date('2026-11-18T09:30:00Z');
const elapsed = { fromMs: start.getTime(), toMs: end.getTime() };

type Alert = Parameters<typeof publishSweepOutage>[3];
interface Fixture {
  read(at: Date): Promise<{ state: string }>;
  record(at: Date, failed?: string[]): Promise<SweepRecovery | undefined>;
  alert(episode: WatchdogEpisode, notify: Alert): Promise<string>;
  episode(observation: WatchdogObservation, at: Date): Promise<WatchdogEpisode | null>;
  push(provider: () => void): Alert;
  chat: ApplicationChatPersistence;
  ratings(): PulseCardRatingRepository;
  readRatings: ReadPulseCardRatings;
  outbox: NotificationOutboxRepository;
  nudgePolicy: NudgePolicyRepository;
  publish(
    recovery: SweepRecovery,
    notify?: OwnerNotifier['notifyOwner'],
  ): ReturnType<typeof publishPostgresSweepRecovery>;
  acknowledge(recovery: SweepRecovery): Promise<void>;
  seed(): Promise<RecoveryMailSource[]>;
  admit: PulseRepository['admitNotice'];
  recoveryCosts(owner: string, asOf: Date): Promise<RecoveryCostPublication[]>;
  removeCostWitness(messageId: string, type?: string): Promise<void>;
  seedCalendar(complete: boolean, atCapacity?: boolean): Promise<void>;
  saved(): Promise<{ messages: Array<string | null>; parts: unknown[]; keys: string[] }>;
  close(): Promise<void>;
}

function durablePush(
  repo: NotificationOutboxRepository,
  agentId: string,
  provider: () => void,
): Alert {
  return async ({ deliveryKey, urgency, purpose, text }) => {
    expect(urgency).toBe('interrupt');
    expect(purpose).toBe('watchdog-outage');
    return sendNotificationOutboxLeg(
      repo,
      {
        agentId,
        deliveryKey,
        legKey: 'push:fixture-device',
        adapter: 'push',
        destination: { device: 'fixture-device' },
        payload: { text },
        now: between,
      },
      async () => {
        provider();
        return { status: 'delivered' };
      },
    );
  };
}

function records(agentId: string) {
  const mail = [
    { channelMessageId: 'gmail:cancel', subject: 'Saturday booking', importance: 1 },
    { channelMessageId: 'gmail:move', subject: 'Tuesday booking', importance: 1 },
    {
      channelMessageId: 'gmail:handled',
      providerThreadId: 'thread-follow-up',
      subject: 'Previously answered',
      importance: 5,
      obligationStatus: 'superseded',
      providerReceivedAt: new Date(+between - 1),
    },
    {
      channelMessageId: 'gmail:resolved',
      subject: 'Already handled',
      importance: 5,
      obligationStatus: 'resolved',
    },
    {
      channelMessageId: 'gmail:reported',
      providerThreadId: 'thread-follow-up',
      subject: 'Important notice',
      importance: 5,
    },
    { channelMessageId: 'gmail:secret', subject: 'Door code ABC123', importance: 5 },
    {
      channelMessageId: 'gmail:token',
      subject: 'Access https://example.invalid/reset?token=sensitive-token',
      importance: 5,
    },
    {
      channelMessageId: 'gmail:identity',
      subject: 'Hotel changed — qr62xx',
      dates: [{ bookingIdentity: 'QR62XX' }],
      importance: 5,
    },
    {
      channelMessageId: 'gmail:old',
      subject: 'Previous important notice',
      importance: 5,
      providerReceivedAt: start,
    },
    {
      channelMessageId: 'gmail:later',
      subject: 'Later important notice',
      importance: 5,
      providerReceivedAt: new Date(end.getTime() + 1),
    },
    {
      channelMessageId: 'gmail:untrusted',
      subject: 'Untrusted important notice',
      importance: 5,
      authenticated: false,
    },
  ].map((row) => ({
    id: randomUUID(),
    agentId,
    fromEmail: 'example@example.invalid',
    authenticated: true,
    createdAt: end,
    providerReceivedAt: between,
    ...row,
  }));
  const bookings = Object.entries({ 'gmail:cancel': 'cancelled', 'gmail:move': 'rescheduled' }).map(
    ([sourceChannelMessageId, lifecycle]) => ({
      id: randomUUID(),
      agentId,
      bookingKey: `synthetic-${lifecycle}`,
      lifecycle,
      dates: [],
      sourceChannelMessageId,
      sourceReceivedAt: between,
      sourceAuthenticated: true,
      version: 2,
    }),
  );
  return { mail, bookings };
}

function calendarRecords(agentId: string, atCapacity = false) {
  const eventStart = '2026-11-21T15:00:00Z';
  const examples = [
    { eventId: 'moved', summary: 'Training session', kind: 'moved' as const, at: between },
    { eventId: 'cancelled', summary: 'Workshop', kind: 'cancelled' as const, at: between },
    { eventId: 'already-told', summary: 'Already reported', kind: 'moved' as const, at: between },
    { eventId: 'old', summary: 'Before the gap', kind: 'cancelled' as const, at: start },
    {
      eventId: 'unverified',
      summary: 'Missing without confirmation',
      kind: 'cancelled' as const,
      at: between,
    },
  ];
  if (atCapacity) {
    for (const [index, minutes] of [110, 105, 100, 30].entries())
      examples.push({
        eventId: `extra-${index}`,
        summary: `Fixture move ${index + 1}`,
        kind: 'moved',
        at: new Date(start.getTime() + minutes * 60_000),
      });
  }
  const key = (row: (typeof examples)[number]) =>
    `calendar-${row.kind}:fixture-calendar:${row.eventId}${row.kind === 'moved' ? ':' + eventStart : ''}`;
  const snapshots = examples.map(({ eventId, summary }) => ({
    id: randomUUID(),
    agentId,
    calendarId: 'fixture-calendar',
    eventId,
    summary,
    start: eventStart,
    end: '2026-11-21T16:00:00Z',
    updatedAt: start,
  }));
  const observations: CalendarRecoveryObservation[] = examples
    .filter((row) => row.eventId !== 'unverified')
    .map((row) => ({
      event: calendarRecoveryHash('fixture-calendar', row.eventId),
      moment: calendarRecoveryHash(key(row)),
      matchingFact: calendarRecoveryFact(row.kind, row.summary, eventStart),
      kind: row.kind,
      observedAt: row.at.getTime(),
    }));
  const told = examples[2];
  if (!told) throw new Error('Missing stored observation fixture');
  const delivered = {
    id: randomUUID(),
    agentId,
    kind: 'calendar-moved',
    momentKey: key(told),
    summary: told.summary,
    deliveredAt: between,
  };
  const source = {
    id: randomUUID(),
    agentId,
    fromEmail: 'example@example.invalid',
    authenticated: true,
    subject: 'Provider notice for training session',
    channelMessageId: 'gmail:calendar-move',
    importance: 5,
    createdAt: end,
    providerReceivedAt: between,
  };
  const booking = {
    id: randomUUID(),
    agentId,
    bookingKey: 'calendar-move',
    lifecycle: 'rescheduled',
    dates: [{ what: 'Training session', iso: eventStart, dateRole: 'event_start' }],
    sourceChannelMessageId: source.channelMessageId,
    sourceReceivedAt: between,
    sourceAuthenticated: true,
    version: 1,
  };
  const lateBookingMail = {
    ...source,
    id: randomUUID(),
    subject: 'Late workshop cancellation',
    channelMessageId: 'gmail:late-booking',
    importance: 1,
    providerReceivedAt: new Date(end.getTime() - 2),
  };
  const weakerMail = {
    ...source,
    id: randomUUID(),
    subject: 'Recent important mail',
    channelMessageId: 'gmail:recent-important',
    providerThreadId: 'fixture-important-thread',
    importance: 4,
    providerReceivedAt: new Date(end.getTime() - 1),
  };
  return {
    snapshots,
    observations,
    delivered,
    mail: atCapacity
      ? [
          source,
          lateBookingMail,
          weakerMail,
          {
            ...weakerMail,
            id: randomUUID(),
            channelMessageId: 'gmail:other-important',
            providerReceivedAt: new Date(end.getTime() - 2),
          },
        ]
      : [source],
    bookings: atCapacity
      ? [
          booking,
          {
            ...booking,
            id: randomUUID(),
            bookingKey: 'late-booking',
            lifecycle: 'cancelled',
            dates: [],
            sourceChannelMessageId: lateBookingMail.channelMessageId,
            sourceReceivedAt: lateBookingMail.providerReceivedAt,
          },
        ]
      : [booking],
  };
}

async function postgres(): Promise<Fixture> {
  const { db, close } = await createIsolatedTestDatabase();
  const agentId = await assertPostgresInstallationOwner(db);
  return {
    read: (at) => readPostgresSweepHealth(db, at),
    record: (at, failed = []) => recordPostgresSweepHeartbeat(db, at, at, failed, []),
    alert: (episode, notify) =>
      publishSweepOutage(
        createPostgresPulseAdmissionRepository(db),
        agentId,
        episode,
        notify,
        between,
      ),
    episode: (observation, at) => recordPostgresWatchdogEpisode(db, agentId, observation, at),
    push: (provider) =>
      durablePush(createPostgresNotificationOutboxRepository(db), agentId, provider),
    chat: createPostgresApplicationChatPersistence(db),
    ratings: () => createPostgresPulseCardRatingRepository(db),
    readRatings: postgresPulseCardRatings(db),
    outbox: createPostgresNotificationOutboxRepository(db),
    nudgePolicy: createPostgresNudgePolicyRepository(db),
    publish: (recovery, notify) => publishPostgresSweepRecovery(db, recovery, end, notify),
    acknowledge: (recovery) => acknowledgePostgresSweepRecovery(db, recovery),
    admit: createPostgresPulseAdmissionRepository(db).admitNotice,
    recoveryCosts: (owner, asOf) => postgresRecoveryCostPublications(db, owner, asOf),
    async removeCostWitness(messageId, type = 'data-recovery-no-model-dispatch') {
      const [row] = await db
        .select({ parts: messages.parts })
        .from(messages)
        .where(eq(messages.id, messageId));
      if (!Array.isArray(row?.parts)) throw new Error('Missing recovery message');
      await db
        .update(messages)
        .set({
          parts: row.parts.filter((part) => part?.type !== type),
        })
        .where(eq(messages.id, messageId));
    },
    async seed() {
      const { mail, bookings } = records(agentId);
      await db.insert(emailIngest).values(mail);
      await db.insert(emailBookingOccurrences).values(bookings);
      return mail;
    },
    async seedCalendar(complete, atCapacity) {
      const { snapshots, observations, delivered, mail, bookings } = calendarRecords(
        agentId,
        atCapacity,
      );
      await db.insert(calendarEventSnapshots).values(snapshots);
      await db.insert(proactiveMoments).values(delivered);
      await db.insert(emailIngest).values(mail);
      await db.insert(emailBookingOccurrences).values(bookings);
      await recordPostgresCalendarRecovery(db, agentId, null, between, complete, observations);
    },
    async saved() {
      return {
        parts: (await db.select({ parts: messages.parts }).from(messages)).flatMap(
          (row) => row.parts as unknown[],
        ),
        messages: (await db.select({ text: messages.text }).from(messages)).map((row) => row.text),
        keys: (await db.select({ key: proactiveMoments.momentKey }).from(proactiveMoments)).map(
          (row) => row.key,
        ),
      };
    },
    close,
  };
}

async function firestore(): Promise<Fixture> {
  // The push transport and outbox share the same live dispatch clock.
  const store = emulatorStore();
  const agentId = randomUUID();
  await store
    .doc('agents', agentId)
    .set({ id: agentId, name: 'Fixture Assistant', timezone: 'UTC' });
  return {
    read: (at) => readFirestoreSweepHealth(store, agentId, at),
    record: (at, failed = []) => recordFirestoreSweepHeartbeat(store, agentId, at, at, failed, []),
    alert: (episode, notify) =>
      publishSweepOutage(new FirestorePulseRepository(store), agentId, episode, notify, between),
    episode: (observation, at) => recordFirestoreWatchdogEpisode(store, agentId, observation, at),
    push: (provider) =>
      durablePush(new FirestoreNotificationOutboxRepository(store, agentId), agentId, provider),
    chat: new FirestoreApplicationChatPersistence(store, agentId),
    ratings: () => new FirestorePulseCardRatingRepository(store),
    readRatings: firestorePulseCardRatings(store),
    outbox: new FirestoreNotificationOutboxRepository(store, agentId),
    nudgePolicy: new FirestoreNudgePolicyRepository(store, agentId),
    publish: (recovery, notify) =>
      publishFirestoreSweepRecovery(store, agentId, recovery, end, notify),
    acknowledge: (recovery) => acknowledgeFirestoreSweepRecovery(store, recovery),
    admit: (input) => new FirestorePulseRepository(store).admitNotice(input),
    async recoveryCosts(owner, asOf) {
      return (await firestorePulseCostPublications(store, owner, asOf)).publications.filter(
        (publication): publication is RecoveryCostPublication =>
          isRecoveryPublicationKind(publication.kind),
      );
    },
    async removeCostWitness(messageId, type = 'data-recovery-no-model-dispatch') {
      const ref = store.doc('messages', messageId);
      const parts: unknown = (await ref.get()).get('parts');
      if (!Array.isArray(parts)) throw new Error('Missing recovery message');
      await ref.update({
        parts: parts.filter((part) => part?.type !== type),
      });
    },
    async seed() {
      const { mail, bookings } = records(agentId);
      const batch = store.db.batch();
      for (const row of mail) batch.create(store.doc('emailIngest', row.id), row);
      for (const row of bookings) batch.create(store.doc('emailBookingOccurrences', row.id), row);
      await batch.commit();
      return mail;
    },
    async seedCalendar(complete, atCapacity) {
      const { snapshots, observations, delivered, mail, bookings } = calendarRecords(
        agentId,
        atCapacity,
      );
      const batch = store.db.batch();
      for (const row of snapshots) batch.create(store.doc('calendarEventSnapshots', row.id), row);
      batch.create(store.doc('proactiveMoments', delivered.id), delivered);
      for (const row of mail) batch.create(store.doc('emailIngest', row.id), row);
      for (const row of bookings) batch.create(store.doc('emailBookingOccurrences', row.id), row);
      await batch.commit();
      await new FirestorePulseRepository(store).recordCalendarRecovery(
        agentId,
        null,
        between,
        complete,
        observations,
      );
    },
    async saved() {
      return {
        parts: (await store.collection('messages').get()).docs.flatMap(
          (row) => row.get('parts') ?? [],
        ),
        messages: (await store.collection('messages').get()).docs.map((d) => d.get('text')),
        keys: (await store.collection('proactiveMoments').get()).docs.map((d) =>
          d.get('momentKey'),
        ),
      };
    },
    close: () => disposeStore(store),
  };
}

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'counts only the saved catch-up Review target in Activity push results',
  async () => {
    const store = emulatorStore(() => end);
    const agentId = randomUUID();
    const owner = { id: agentId, name: 'Fixture Assistant', timezone: 'UTC' };
    const payloads: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(end);
    try {
      await store.doc('agents', agentId).set(owner);
      const apns = capturePush(payloads);
      const notify: OwnerNotifier['notifyOwner'] = (input) =>
        notifyOwnerByPush(
          {
            apns,
            owner: async () => owner,
            devices: {
              listActive: async () => [
                { token: 'synthetic-recovery-device', environment: 'sandbox' },
              ],
              invalidate: async () => {},
            },
            notificationOutbox: new FirestoreNotificationOutboxRepository(store, agentId),
            admitAmbientSleepWindow: async () => ({ deliver: true }),
          },
          input,
        );
      const publish = () => publishFirestoreSweepRecovery(store, agentId, elapsed, end, notify);
      const saved = await publish();
      if (saved.status !== 'persisted') throw new Error('Missing catch-up publication');
      expect(await publish()).toEqual({ status: 'already-said' });
      expect(payloads).toHaveLength(1);
      const asOf = new Date(+end + 1);
      const read = async () =>
        (await firestorePulseCostPublications(store, agentId, asOf, true)).phoneOutcomes;
      const expected = {
        kind: 'sweep-recovery',
        saved: 1,
        acknowledged: 1,
        skipped: 0,
        failed: 0,
        unknown: 0,
      };
      const unknown = [{ ...expected, acknowledged: 0, unknown: 1 }];
      expect((await firestorePulseCostPublications(store, agentId, asOf)).phoneOutcomes).toBeNull();
      expect(await read()).toEqual([expected]);
      const [leg] = (await store.collection('notificationOutbox').get()).docs;
      if (!leg) throw new Error('Missing catch-up push receipt');
      for (const change of [
        { 'payload.data.messageId': randomUUID() },
        { 'payload.data.agentId': randomUUID() },
        { 'payload.data.conversationId': randomUUID() },
        { 'payload.data.taskId': randomUUID() },
        { 'payload.data.commitmentId': randomUUID() },
        { 'payload.purpose': 'leave-by' },
        { 'payload.category': 'ASSISTANT_UPDATE' },
        { 'payload.data.messageKind': 'topic-watch' },
      ]) {
        await leg.ref.update(change);
        expect(await read()).toEqual(unknown);
        await leg.ref.set(leg.data());
      }
      expect(await read()).toEqual([expected]);
      const message = store.doc('messages', saved.messageId);
      const parts: unknown = (await message.get()).get('parts');
      if (!Array.isArray(parts)) throw new Error('Missing catch-up parts');
      const card = parts.find((part) => part?.type === 'data-card');
      if (!card) throw new Error('Missing catch-up card');
      await message.update({ parts: [...parts, card] });
      expect(await read()).toEqual([]);
      await message.update({ parts });
      await leg.ref.delete();
      expect(await read()).toEqual(unknown);
      await message.update({ hiddenAt: end });
      expect(await read()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await disposeStore(store);
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'counts a previously reported mail item once when the saved catch-up contains no new items',
  async () => {
    const store = emulatorStore(() => end);
    const agentId = randomUUID();
    try {
      await store.doc('agents', agentId).set({ id: agentId, timezone: 'UTC' });
      const mail = records(agentId).mail.find((row) => row.channelMessageId === 'gmail:reported');
      if (!mail) throw new Error('Missing previously reported fixture');
      await store.doc('emailIngest', mail.id).create(mail);
      const pulse = new FirestorePulseRepository(store);
      expect(
        await pulse.admitNotice({
          agentId,
          now: between,
          observationFence: null,
          pacing: { gapSince: between, windowSince: start, dailyCap: 6 },
          moment: { kind: 'mail-action', key: 'mail-action:gmail:reported', summary: mail.subject },
          notice: { text: mail.subject, extraParts: [] },
        }),
      ).toMatchObject({ status: 'persisted' });
      const notify = vi.fn<OwnerNotifier['notifyOwner']>();
      const publish = () => publishFirestoreSweepRecovery(store, agentId, elapsed, end, notify);
      const saved = await publish();
      if (saved.status !== 'persisted') throw new Error('Missing saved recovery summary');
      expect(await publish()).toEqual({ status: 'already-said' });
      expect(notify).toHaveBeenCalledOnce();
      const key = `sweep-recovery:${elapsed.fromMs}`;
      const counts = {
        candidates: 1,
        saved: 0,
        alreadyReported: 1,
        calendarOverlap: 0,
        sameMailThread: 0,
        digestLimit: 0,
      };
      const summary = [
        'While I was away',
        'Scheduled checks resumed after a gap of 180 minutes.',
        'No complete Calendar read was recorded during this gap.',
        'From the authenticated mail available for that period:',
        'I found no additional booking changes or important mail in the records I checked.',
      ].join('\n');
      const chat = new FirestoreApplicationChatPersistence(store, agentId);
      const view = await getChatConversationView(chat, saved.conversationId, {
        savedMessageTarget: {
          kind: 'pulse-review',
          agentId,
          messageId: saved.messageId,
          conversationId: saved.conversationId,
        },
      });
      expect(view?.notificationMessageId).toBe(saved.messageId);
      const visible = view?.messages.find((row) => row.id === saved.messageId);
      expect(visible?.parts).toContainEqual(
        expect.objectContaining({ type: 'text', text: summary }),
      );
      expect(JSON.stringify(visible)).not.toContain(mail.subject);
      const read = async () => {
        const { publications } = await firestorePulseCostPublications(
          store,
          agentId,
          new Date(+end + 1),
        );
        return publications.filter((row) => row.kind === 'sweep-recovery');
      };
      const verified = await read();
      expect(verified).toEqual([
        expect.objectContaining({
          messageId: saved.messageId,
          publicationKey: key,
          noModelDispatch: true,
          catchUpCounts: counts,
        }),
      ]);
      const message = store.doc('messages', saved.messageId);
      const parts: unknown = (await message.get()).get('parts');
      if (!Array.isArray(parts)) throw new Error('Missing saved summary parts');
      const withoutCounts = parts.filter((part) => part?.type !== 'data-catch-up-candidate-counts');
      for (const invalid of [
        { ...counts, candidates: 0, alreadyReported: 0 },
        { ...counts, candidates: 2, sameMailThread: 1 },
        { ...counts, alreadyReported: 0, calendarOverlap: 1 },
      ]) {
        await message.update({
          parts: [...withoutCounts, catchUpCandidateWitness(key, end, invalid)],
        });
        expect((await read())[0]).not.toHaveProperty('catchUpCounts');
      }
      await message.update({
        parts: parts.map((part) =>
          part?.type === 'text' ? { ...part, text: 'Other summary' } : part,
        ),
      });
      expect((await read())[0]).not.toHaveProperty('catchUpCounts');
      await message.update({ parts, hiddenAt: end });
      expect(await read()).toEqual([]);
      await message.update({ hiddenAt: null });
      expect(await read()).toEqual(verified);
    } finally {
      await disposeStore(store);
    }
  },
  90_000,
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'finds outage mail and its booking after a backlog of unrelated records',
  async () => {
    const store = emulatorStore(() => end);
    const agentId = randomUUID();
    try {
      await store.doc('agents', agentId).set({ id: agentId, timezone: 'UTC' });
      const { mail, bookings } = records(agentId);
      const batch = store.db.batch();
      for (const row of mail) batch.create(store.doc('emailIngest', row.id), row);
      // Put the matching sources in the second Firestore 'in' query.
      for (let i = 0; i < 30; i++) {
        const id = `routine-${i}`;
        batch.create(store.doc('emailIngest', id), {
          id,
          agentId,
          channelMessageId: id,
          authenticated: true,
          subject: 'Routine mail',
          importance: 1,
          createdAt: end,
          providerReceivedAt: end,
        });
      }
      for (const row of bookings) {
        const id = `zz-test-${row.id}`;
        batch.create(store.doc('emailBookingOccurrences', id), { ...row, id });
      }
      await batch.commit();

      // A busy mailbox can be well ahead of the sweep that retries the digest.
      const after = new Date(end.getTime() + 60_000);
      for (let offset = 0; offset < 2000; offset += 400) {
        const history = store.db.batch();
        for (let i = offset; i < offset + 400; i++) {
          const id = `a-history-${i}`;
          history.create(store.doc('emailBookingOccurrences', id), {
            id,
            agentId,
            sourceChannelMessageId: id,
            sourceReceivedAt: start,
          });
        }
        await history.commit();
      }
      const newer = store.db.batch();
      for (let i = 0; i < 500; i++) {
        const id = `after-${i}`;
        newer.create(store.doc('emailIngest', id), {
          id,
          agentId,
          channelMessageId: id,
          createdAt: after,
          providerReceivedAt: after,
        });
      }
      await newer.commit();
      await publishFirestoreSweepRecovery(store, agentId, elapsed, after);
      const saved = await store.collection('messages').get();
      expect(saved.docs.map((doc) => doc.get('text'))).toEqual([
        expect.stringContaining('Booking cancellation · Saturday booking'),
      ]);
      expect(saved.docs[0]?.get('text')).toContain('Important mail · Important notice');
    } finally {
      await disposeStore(store);
    }
  },
  90_000,
);

it('rejects malformed, duplicated and unoffered watchdog feedback', () => {
  const key = 'watchdog-outage:123';
  const card = watchdogFeedbackCard(key, 'sweep');
  const eligible = (parts: unknown[], id = key) => isPulseRatingCard(parts, id, 'watchdog-outage');
  expect(eligible([card])).toBe(true);
  expect(eligible([card, card])).toBe(false);
  expect(eligible([{ type: 'text', text: WATCHDOG_OUTAGE_TEXT.sweep }])).toBe(false);
  for (const override of [
    { pulseRatingAvailable: false },
    { accompaniesProse: false },
    { title: 'Other alert' },
  ])
    expect(eligible([{ ...card, data: { ...card.data, ...override } }])).toBe(false);
  for (const id of ['sweep-recovery:123', 'watchdog-outage:bad-key'])
    expect(eligible([watchdogFeedbackCard(id, 'sweep')], id)).toBe(false);
});

for (const [driver, fixture] of [
  ['PostgreSQL', postgres],
  ['Firestore', firestore],
] as const) {
  describe(driver, () => {
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'binds outage feedback to one visible incident without changing push, cost or legacy alerts',
      async () => {
        const f = await fixture();
        try {
          const { id: agentId } = await f.chat.resolveAgent();
          const sweep = { reason: 'sweep', key: `watchdog-outage:${elapsed.fromMs}` } as const;
          const briefing = {
            reason: 'briefing',
            key: `watchdog-outage:briefing:${randomUUID()}`,
          } as const;
          const notify = vi.fn<Alert>();
          for (const episode of [sweep, briefing]) {
            expect(await f.alert(episode, notify)).toBe('persisted');
            expect(notify).toHaveBeenLastCalledWith({
              text: WATCHDOG_OUTAGE_TEXT[episode.reason],
              conversationId: null,
              urgency: 'interrupt',
              purpose: 'watchdog-outage',
              deliveryKey: episode.key,
            });
          }
          const text = WATCHDOG_OUTAGE_TEXT.sweep;
          const legacyKey = 'watchdog-outage:1';
          const legacy = await f.admit({
            agentId,
            now: between,
            observationFence: null,
            pacing: { gapSince: between, windowSince: between, dailyCap: 0 },
            moment: { kind: 'watchdog-outage', key: legacyKey, summary: text },
            notice: { text, extraParts: [] },
          });
          if (legacy.status !== 'persisted') throw new Error('Missing prior text-only alert');
          const { conversationId } = legacy;
          const target = (cardId: string) => ({
            cardId,
            conversationId,
            messageId: pulseNoticeMessageId(agentId, cardId),
          });
          const card = target(sweep.key);
          const other = target(briefing.key);
          const read = () => getChatConversationView(f.chat, conversationId, {});
          const view = await read();
          for (const episode of [sweep, briefing]) {
            const saved = view?.messages.find((row) => row.id === target(episode.key).messageId);
            expect(saved?.parts).toContainEqual({
              type: 'text',
              text: WATCHDOG_OUTAGE_TEXT[episode.reason],
            });
            expect(saved?.parts).toContainEqual(watchdogFeedbackCard(episode.key, episode.reason));
          }
          const report = async (asOf = end) =>
            (await pulseCardRatingsView(f.readRatings, agentId, asOf))?.find(
              (row) => row.label === 'Watchdog outage',
            );
          expect(await report()).toMatchObject({ eligible: 2, rated: 0, useful: 0 });
          const choice = {
            verdict: 'useful',
            operationId: randomUUID(),
            expectedRevision: 0,
          } as const;
          const op = randomUUID();
          const vote = () => pulseCardRating(f.chat, f.ratings(), card, choice);
          const dismiss = () => dismissPulseCard(f.chat, f.ratings(), card, op);
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(new Date(+between + 500));
          for (const invalid of [
            target(legacyKey),
            { ...card, messageId: other.messageId },
            { ...card, conversationId: randomUUID() },
          ]) {
            expect(await pulseCardRating(f.chat, f.ratings(), invalid, choice)).toBeNull();
            expect(await dismissPulseCard(f.chat, f.ratings(), invalid, op)).toBeNull();
          }
          const saved = await vote();
          expect(saved?.receipt).toEqual({ verdict: 'useful', revision: 1 });
          expect(await vote()).toEqual(saved);
          expect(
            await pulseCardRating(f.chat, f.ratings(), other, {
              ...choice,
              verdict: 'not_useful',
              operationId: randomUUID(),
            }),
          ).toMatchObject({ receipt: { verdict: 'not_useful', revision: 1 } });
          expect((await report())?.dismissed).toBeUndefined();
          const receipt = await dismiss();
          if (driver === 'Firestore') {
            expect(receipt?.operationId).toBe(op);
            expect(await dismiss()).toEqual(receipt);
            expect((await pulseCardRating(f.chat, f.ratings(), card))?.dismissal).toEqual(receipt);
          } else expect(receipt).toBeNull();
          vi.useRealTimers();
          expect(await report(new Date(+between + 250))).toMatchObject({
            eligible: 2,
            rated: 0,
            useful: 0,
          });
          expect(await report()).toMatchObject({
            eligible: 2,
            rated: 2,
            useful: 1,
            ...(driver === 'Firestore' && { dismissed: 1 }),
          });
          expect(
            (await read())?.messages.find((row) => row.id === card.messageId)?.parts,
          ).toContainEqual({ type: 'text', text });
          expect(await f.chat.setMessageHidden(agentId, conversationId, card.messageId, true)).toBe(
            true,
          );
          expect(await vote()).toBeNull();
          expect(await dismiss()).toBeNull();
          expect(await report()).toMatchObject({ eligible: 1, rated: 1, useful: 0 });
          expect(
            await f.chat.setMessageHidden(agentId, conversationId, card.messageId, false),
          ).toBe(true);
          expect((await pulseCardRating(f.chat, f.ratings(), card))?.receipt).toEqual(
            saved?.receipt,
          );
          expect(await f.alert(sweep, notify)).toBe('already-said');
          expect(notify).toHaveBeenCalledTimes(3);
          expect((await f.saved()).messages).toHaveLength(3);
          expect(
            (await f.recoveryCosts(agentId, end)).filter((row) => row.noModelDispatch),
          ).toHaveLength(2);
          await f.removeCostWitness(card.messageId, 'data-card');
          expect(await vote()).toBeNull();
          expect(await dismiss()).toBeNull();
          expect(await report()).toMatchObject({ eligible: 1, rated: 1, useful: 0 });
        } finally {
          vi.useRealTimers();
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'recovers only confirmed withheld calendar changes and deduplicates matching mail',
      async () => {
        for (const complete of [true, false]) {
          const f = await fixture();
          try {
            await f.seedCalendar(complete);
            expect(await f.publish(elapsed)).toMatchObject({ status: 'persisted' });
            const digest = (await f.saved()).messages.find((text) =>
              text?.startsWith('While I was away'),
            );
            expect(digest).toContain('Calendar move · Training session');
            expect(digest).toContain('Calendar cancellation · Workshop');
            for (const excluded of [
              'Provider notice for training session',
              'Already reported',
              'Before the gap',
              'Missing without confirmation',
            ])
              expect(digest).not.toContain(excluded);
            expect(digest?.includes('No complete Calendar read was recorded')).toBe(!complete);
          } finally {
            await f.close();
          }
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'ranks Calendar, booking and important mail together when recovery reaches capacity',
      async () => {
        const f = await fixture();
        try {
          await f.seedCalendar(true, true);
          const first = await f.publish(elapsed);
          expect(first).toMatchObject({ status: 'persisted' });
          expect(await f.publish(elapsed)).toEqual({ status: 'already-said' });
          const { messages } = await f.saved();
          expect(messages).toHaveLength(1);
          const lines = messages[0]?.split('\n').filter((line) => line.startsWith('- '));
          expect(lines).toEqual([
            '- Calendar move · Fixture move 1',
            '- Calendar move · Fixture move 2',
            '- Calendar move · Fixture move 3',
            expect.stringMatching(/^- Calendar (move · Training session|cancellation · Workshop)$/),
            expect.stringMatching(/^- Calendar (move · Training session|cancellation · Workshop)$/),
            '- Booking cancellation · Late workshop cancellation',
          ]);
          expect(lines).toEqual(
            expect.arrayContaining([
              '- Calendar move · Training session',
              '- Calendar cancellation · Workshop',
            ]),
          );
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver !== 'Firestore' || !process.env.FIRESTORE_EMULATOR_HOST)(
      'binds verified candidate holds to one saved digest across replay and missing evidence',
      async () => {
        const f = await fixture();
        try {
          await f.seedCalendar(true, true);
          const owner = await f.chat.resolveAgent();
          const asOf = new Date(+end + 1);
          const first = await f.publish(elapsed);
          if (first.status !== 'persisted') throw new Error('Missing saved digest');
          expect(await f.publish(elapsed)).toEqual({ status: 'already-said' });
          const [receipt] = await f.recoveryCosts(owner.id, asOf);
          expect(receipt).toMatchObject({
            messageId: first.messageId,
            publicationKey: `sweep-recovery:${elapsed.fromMs}`,
            catchUpCounts: {
              candidates: 11,
              saved: 6,
              alreadyReported: 1,
              calendarOverlap: 1,
              sameMailThread: 1,
              digestLimit: 2,
            },
          });
          expect(await f.recoveryCosts(owner.id, asOf)).toHaveLength(1);
          await f.removeCostWitness(first.messageId, 'data-catch-up-candidate-counts');
          expect((await f.recoveryCosts(owner.id, asOf))[0]).not.toHaveProperty('catchUpCounts');
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver !== 'Firestore' || !process.env.FIRESTORE_EMULATOR_HOST)(
      'counts the latest evidence after stale catch-up admission is retried',
      async () => {
        const f = await fixture();
        const admit = FirestorePulseRepository.prototype.admitNotice;
        const raced = vi.spyOn(FirestorePulseRepository.prototype, 'admitNotice');
        try {
          await f.seed();
          const owner = await f.chat.resolveAgent();
          const mailKey = 'mail-action:gmail:reported';
          raced.mockImplementationOnce(async function (this: FirestorePulseRepository, draft) {
            expect(draft.recoveryMailSources).toContainEqual(
              expect.objectContaining({ channelMessageId: 'gmail:reported' }),
            );
            expect(
              await admit.call(this, {
                agentId: owner.id,
                now: between,
                observationFence: null,
                pacing: { gapSince: between, windowSince: start, dailyCap: 6 },
                moment: { kind: 'mail-action', key: mailKey, summary: 'Important notice' },
                notice: { text: 'Important notice', extraParts: [] },
              }),
            ).toMatchObject({ status: 'persisted' });
            const rejected = await admit.call(this, draft);
            expect(rejected.status).toBe('stale-source');
            return rejected;
          });
          const notify = vi.fn<OwnerNotifier['notifyOwner']>();
          const result = await f.publish(elapsed, notify);
          expect(result).toMatchObject({ status: 'persisted' });
          expect(raced).toHaveBeenCalledTimes(2);
          expect(notify).toHaveBeenCalledOnce();
          const receipts = await f.recoveryCosts(owner.id, new Date(+end + 1));
          expect(receipts).toHaveLength(1);
          expect(receipts[0]?.catchUpCounts).toEqual({
            candidates: 6,
            saved: 5,
            alreadyReported: 1,
            calendarOverlap: 0,
            sameMailThread: 0,
            digestLimit: 0,
          });
        } finally {
          raced.mockRestore();
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver !== 'Firestore' || !process.env.FIRESTORE_EMULATOR_HOST)(
      'rebuilds a draft after a verified owner reply without retiring unrelated mail',
      async () => {
        const f = await fixture();
        const admit = FirestorePulseRepository.prototype.admitNotice;
        const raced = vi.spyOn(FirestorePulseRepository.prototype, 'admitNotice');
        try {
          await f.seed();
          const owner = await f.chat.resolveAgent();
          raced.mockImplementationOnce(async function (this: FirestorePulseRepository, draft) {
            const selected = draft.recoveryMailSources?.find(
              (row) => row.channelMessageId === 'gmail:reported',
            );
            if (!selected) throw new Error('Expected an ordinary email in the draft');
            expect(draft.notice.text).toContain('Important notice');
            await this.store
              .doc('emailIngest', selected.id)
              .update({ obligationStatus: 'superseded', obligationVersion: 1 });
            const rejected = await admit.call(this, draft);
            expect(rejected.status).toBe('stale-source');
            return rejected;
          });
          const notify = vi.fn<OwnerNotifier['notifyOwner']>();
          expect(await f.publish(elapsed, notify)).toMatchObject({ status: 'persisted' });
          expect(raced).toHaveBeenCalledTimes(2);
          const saved = await f.saved();
          expect(saved.messages).toHaveLength(1);
          expect(saved.messages[0]).not.toContain('Important notice');
          expect(saved.messages[0]).toContain('Important mail · Hotel changed');
          expect(saved.messages[0]).toContain('Booking cancellation · Saturday booking');
          const [receipt] = await f.recoveryCosts(owner.id, new Date(+end + 1));
          expect(receipt?.catchUpCounts).toMatchObject({
            candidates: 5,
            saved: 5,
            alreadyReported: 0,
          });
          expect(await f.publish(elapsed, notify)).toEqual({ status: 'already-said' });
          expect(notify).toHaveBeenCalledOnce();
        } finally {
          raced.mockRestore();
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver !== 'Firestore' || !process.env.FIRESTORE_EMULATOR_HOST)(
      'keeps quiet recovery without candidate counts',
      async () => {
        const f = await fixture();
        try {
          const owner = await f.chat.resolveAgent();
          expect(await f.publish(elapsed)).toMatchObject({ status: 'persisted' });
          const [receipt] = await f.recoveryCosts(owner.id, new Date(+end + 1));
          expect(receipt?.kind).toBe('sweep-recovery');
          expect(receipt).not.toHaveProperty('catchUpCounts');
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'omits exact previously reported mail and rejects a stale catch-up draft',
      async () => {
        const f = await fixture();
        try {
          const rows = await f.seed();
          const { id: agentId } = await f.chat.resolveAgent();
          const source = (channelMessageId: string) => {
            const row = rows.find((item) => item.channelMessageId === channelMessageId);
            if (!row) throw new Error('Missing fixture source');
            return { id: row.id, channelMessageId };
          };
          const mailKey = 'mail-action:gmail:reported';
          const stale = {
            agentId,
            now: end,
            observationFence: null,
            pacing: { gapSince: end, windowSince: end, dailyCap: 0 },
            moment: {
              kind: 'sweep-recovery',
              key: `sweep-recovery:${elapsed.fromMs}`,
              summary: 'Catch-up',
            },
            recoveryMailSources: [source('gmail:reported')],
            notice: { text: 'Important notice', extraParts: [] },
          };
          for (const invalid of [
            source('gmail:handled'),
            source('gmail:resolved'),
            { ...source('gmail:reported'), channelMessageId: 'gmail:other' },
            { ...source('gmail:reported'), id: randomUUID() },
          ]) {
            expect(await f.admit({ ...stale, recoveryMailSources: [invalid] })).toEqual({
              status: 'stale-source',
            });
          }
          expect((await f.saved()).messages).toHaveLength(0);
          const notified = vi.fn<OwnerNotifier['notifyOwner']>();
          const original = await f.admit({
            agentId,
            now: between,
            observationFence: null,
            pacing: { gapSince: between, windowSince: start, dailyCap: 6 },
            moment: { kind: 'mail-action', key: mailKey, summary: 'Important notice' },
            notice: { text: 'Important notice', extraParts: [] },
          });
          expect(original.status).toBe('persisted');
          expect(await f.admit(stale)).toEqual({ status: 'stale-source' });
          expect((await f.saved()).keys).toEqual([mailKey]);
          const recovered = await f.publish(elapsed, notified);
          if (recovered.status !== 'persisted') throw new Error('Missing fresh catch-up');
          const view = await getChatConversationView(f.chat, recovered.conversationId, {
            savedMessageTarget: {
              kind: 'pulse-review',
              agentId,
              messageId: recovered.messageId,
              conversationId: recovered.conversationId,
            },
          });
          expect(view?.notificationMessageId).toBe(recovered.messageId);
          const digest = view?.messages.find(({ id }) => id === recovered.messageId);
          expect(JSON.stringify(digest)).toContain('Booking cancellation · Saturday booking');
          expect(JSON.stringify(digest)).not.toContain('Important notice');
          expect(await f.publish(elapsed, notified)).toEqual({ status: 'already-said' });
          expect(notified).toHaveBeenCalledOnce();
          console.log(
            'D1_RECOVERY_MAIL_DEDUP',
            JSON.stringify({
              driver,
              mailKey,
              recoveryMessageId: recovered.messageId,
            }),
          );
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'records one alert and one grounded recovery digest over a three-hour gap',
      async () => {
        const f = await fixture();
        try {
          expect((await f.read(start)).state).toBe('missing');
          expect(await f.record(start)).toBeUndefined();
          expect((await f.read(new Date(start.getTime() + 1_799_999))).state).toBe('healthy');
          expect((await f.read(new Date(start.getTime() + 1_800_000))).state).toBe('stale');
          const episode = await f.episode(
            { kind: 'stale', reason: 'sweep', sweepCompletedAt: start.toISOString() },
            between,
          );
          if (!episode) throw new Error('Missing sweep outage episode');
          const provider = vi.fn();
          const push = f.push(provider);
          expect(
            (await Promise.all([f.alert(episode, push), f.alert(episode, push)])).sort(),
          ).toEqual(['already-said', 'persisted']);
          expect(provider).toHaveBeenCalledOnce();

          // The first returning sweep fails. A later healthy pass retains the
          // original gap while concurrent digest attempts race at publication.
          expect(await f.record(end, ['runDueSchedules'])).toEqual(elapsed);
          const later = new Date(end.getTime() + 60_000);
          expect(await f.record(later)).toEqual(elapsed);
          expect(await f.record(end)).toBeUndefined();
          await f.seed();
          const owner = await f.chat.resolveAgent();
          const payloads: string[] = [];
          const apns = capturePush(payloads);
          const notify = vi.fn<OwnerNotifier['notifyOwner']>(async (input) => {
            const target = input.savedMessageTarget;
            if (!target) throw new Error('Recovery push is missing its saved message');
            const exact = await getChatConversationView(f.chat, target.conversationId, {
              savedMessageTarget: target,
            });
            expect(exact?.notificationMessageId).toBe(target.messageId);
            expect(exact?.messages.find(({ id }) => id === target.messageId)?.parts).toContainEqual(
              expect.objectContaining({
                type: 'text',
                text: expect.stringContaining('While I was away'),
              }),
            );
            const delivery = await notifyOwnerByPush(
              {
                apns,
                owner: async () => owner,
                devices: {
                  listActive: async () => [
                    { token: 'synthetic-recovery-device', environment: 'sandbox' },
                  ],
                  invalidate: async () => {},
                },
                notificationOutbox: f.outbox,
                admitAmbientSleepWindow: replayAmbientSleepAdmission(
                  f.nudgePolicy,
                  owner,
                  () => end,
                ),
              },
              input,
            );
            expect(delivery.legs).toMatchObject([{ channel: 'push', status: 'delivered' }]);
            return delivery;
          });
          const result = await Promise.all([
            f.publish(elapsed, notify),
            f.publish(elapsed, notify),
          ]);
          expect(result.map((row) => row.status).sort()).toEqual(['already-said', 'persisted']);
          const persisted = result.find(({ status }) => status === 'persisted');
          if (persisted?.status !== 'persisted') throw new Error('Recovery did not save a digest');
          const target = {
            kind: 'pulse-review' as const,
            agentId: owner.id,
            conversationId: persisted.conversationId,
            messageId: persisted.messageId,
          };
          expect(notify).toHaveBeenCalledOnce();
          expect(payloads).toHaveLength(1);
          const [payload] = payloads;
          if (!payload) throw new Error('Missing generated recovery push');
          expect(JSON.parse(payload)).toMatchObject({
            aps: { category: 'ASSISTANT_PULSE_REVIEW' },
            route: 'chat',
            agentId: target.agentId,
            conversationId: target.conversationId,
            messageId: target.messageId,
            messageKind: target.kind,
          });
          const read = (savedMessageTarget = target) =>
            getChatConversationView(f.chat, target.conversationId, { savedMessageTarget });
          expect(await read({ ...target, agentId: randomUUID() })).toBeNull();
          const view = await read();
          expect(view?.notificationMessageId).toBe(target.messageId);
          const watchdog = view?.messages.find(({ id }) => id !== target.messageId);
          if (!watchdog) throw new Error('Expected the neighboring saved watchdog alert');
          expect(await read({ ...target, messageId: watchdog.id })).toBeNull();
          const cardId = `sweep-recovery:${elapsed.fromMs}`;
          const card = {
            cardId,
            conversationId: target.conversationId,
            messageId: target.messageId,
          };
          const feedback = async () =>
            (await pulseCardRatingsView(f.readRatings, owner.id, new Date(+end + 1000)))?.find(
              ({ label }) => label === 'Scheduled checks resumed',
            );
          const choice = {
            verdict: 'useful' as const,
            expectedRevision: 0,
            operationId: randomUUID(),
          };
          const vote = () => pulseCardRating(f.chat, f.ratings(), card, choice);
          expect(await feedback()).toMatchObject({ eligible: 1, rated: 0, useful: 0 });
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            vi.setSystemTime(new Date(+end + 500));
            const saved = await vote();
            expect(saved).toMatchObject({
              receipt: { verdict: 'useful', revision: 1 },
              conflict: false,
            });
            expect(await vote()).toEqual(saved);
            expect(
              await pulseCardRating(
                f.chat,
                f.ratings(),
                { ...card, messageId: watchdog.id },
                choice,
              ),
            ).toBeNull();
            expect(
              await pulseCardRating(
                f.chat,
                f.ratings(),
                { ...card, cardId: 'sweep-recovery:1' },
                choice,
              ),
            ).toBeNull();
            expect(await f.ratings().rating({ ...card, agentId: randomUUID() }, choice)).toBeNull();
            expect(
              await pulseCardRating(f.chat, f.ratings(), card, {
                ...choice,
                operationId: randomUUID(),
                verdict: 'not_useful',
              }),
            ).toMatchObject({ conflict: true });
          } finally {
            vi.useRealTimers();
          }
          expect(await feedback()).toMatchObject({ eligible: 1, rated: 1, useful: 1 });
          const costAsOf = new Date(+end + 1);
          const publications = await f.recoveryCosts(owner.id, costAsOf);
          expect(publications).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'sweep-recovery',
                messageId: target.messageId,
                noModelDispatch: true,
                taskId: null,
              }),
              expect.objectContaining({
                kind: 'watchdog-outage',
                messageId: watchdog.id,
                noModelDispatch: true,
                taskId: null,
              }),
            ]),
          );
          expect(await f.recoveryCosts(randomUUID(), costAsOf)).toEqual([]);
          expect(proactivePublishingCostsView([], publications)).toMatchObject({
            catchUp: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
            watchdog: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
          });
          expect(
            await f.chat.setMessageHidden(owner.id, target.conversationId, target.messageId, true),
          ).toBe(true);
          expect(await read()).toBeNull();
          expect(await vote()).toBeNull();
          expect(await feedback()).toBeUndefined();
          expect((await f.recoveryCosts(owner.id, costAsOf)).map(({ kind }) => kind)).toEqual([
            'watchdog-outage',
          ]);
          expect(
            await f.chat.setMessageHidden(owner.id, target.conversationId, target.messageId, false),
          ).toBe(true);
          expect((await read())?.notificationMessageId).toBe(target.messageId);
          expect((await pulseCardRating(f.chat, f.ratings(), card))?.receipt).toEqual({
            verdict: 'useful',
            revision: 1,
          });
          expect(await feedback()).toMatchObject({ eligible: 1, rated: 1, useful: 1 });
          await f.removeCostWitness(target.messageId);
          const older = proactivePublishingCostsView([], await f.recoveryCosts(owner.id, costAsOf));
          expect(older).toMatchObject({
            catchUp: { saved: 1, known: 0, unknown: 1, provenZero: 0 },
            watchdog: { saved: 1, known: 1, unknown: 0, provenZero: 1 },
          });
          console.log(
            'H3_RECOVERY_MODEL_COST',
            JSON.stringify({
              driver,
              catchUpMessageId: target.messageId,
              watchdogMessageId: watchdog.id,
              olderCatchUpUnknown: older.catchUp.unknown,
            }),
          );
          await f.acknowledge(elapsed);
          expect(await f.record(new Date(later.getTime() + 60_000))).toBeUndefined();

          const saved = await f.saved();
          expect(saved.keys.sort()).toEqual([
            `sweep-recovery:${elapsed.fromMs}`,
            `watchdog-outage:${elapsed.fromMs}`,
          ]);
          expect(saved.messages).toHaveLength(2);
          expect(saved.parts).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              id: `sweep-recovery:${elapsed.fromMs}`,
              urgencyLabel: 'Catch-up',
              accompaniesProse: true,
            }),
          });
          const digest = saved.messages.find((text) => text?.startsWith('While I was away'));
          expect(digest).toBe(
            [
              'While I was away',
              'Scheduled checks resumed after a gap of 180 minutes.',
              'No complete Calendar read was recorded during this gap.',
              'From the authenticated mail available for that period:',
              '- Booking cancellation · Saturday booking',
              '- Booking rescheduled · Tuesday booking',
              '- Important mail · Hotel changed — [hidden]',
              '- Important mail · Important notice',
              '- Important mail · [hidden]',
              '- Important mail · [hidden]',
            ].join('\n'),
          );
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'replays durable push after a briefing-only outage and dedupes an overlapping sweep outage',
      async () => {
        const f = await fixture();
        try {
          for (const state of ['disabled', 'missing', 'awaiting_first_run']) {
            expect(watchdogObservation({ state: 'healthy', briefing: { state } })).toEqual({
              kind: 'recovered',
            });
          }
          const observation = watchdogObservation({
            state: 'healthy',
            briefing: { state: 'stale' },
          });
          if (!observation) throw new Error('Missing briefing outage observation');
          const episode = await f.episode(observation, start);
          if (!episode) throw new Error('Missing briefing outage episode');
          expect(episode.reason).toBe('briefing');
          const owner = await f.chat.resolveAgent();
          const active = (key: string, id = owner.id) =>
            f.nudgePolicy.isWatchdogEpisodeActive(id, notificationDeliveryKey('outbox', id, key));
          expect(await active(episode.key)).toBe(true);
          expect(await active(episode.key, randomUUID())).toBe(false);
          const interrupted = vi.fn(async () => {
            throw new Error('Stopped before preparing push');
          });
          await expect(f.alert(episode, interrupted)).rejects.toThrow(
            'Stopped before preparing push',
          );
          expect((await f.saved()).messages).toHaveLength(1);

          const both = watchdogObservation({
            state: 'stale',
            completedAt: start.toISOString(),
            briefing: { state: 'stale' },
          });
          if (!both) throw new Error('Missing overlapping outage observation');
          expect(await f.episode(both, between)).toEqual(episode);
          const provider = vi.fn();
          const push = f.push(provider);
          expect(await f.alert(episode, push)).toBe('already-said');
          expect(await f.alert(episode, push)).toBe('already-said');
          expect(provider).toHaveBeenCalledOnce();
          expect(await f.episode(observation, between)).toEqual(episode);
          expect((await f.saved()).messages).toEqual([
            'The daily briefing is overdue. No scheduled briefing has completed within 26 hours.',
          ]);

          expect(await f.episode({ kind: 'recovered' }, end)).toBeNull();
          expect(await active(episode.key)).toBe(false);
          expect(await f.episode(observation, between)).toBeNull();
          const again = await f.episode(observation, new Date(end.getTime() + 1000));
          expect(again?.key).toBeDefined();
          expect(again?.key).not.toBe(episode.key);
          expect(await active(episode.key)).toBe(false);
          if (!again) throw new Error('Missing new outage');
          expect(await active(again.key)).toBe(true);
        } finally {
          await f.close();
        }
      },
      90_000,
    );
  });
}
