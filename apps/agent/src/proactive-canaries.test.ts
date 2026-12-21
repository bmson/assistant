import { randomUUID } from 'node:crypto';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { createGoogleCalendarConnectionService } from '@assistant/application/google-calendar-connection';
import { proactiveCanaryView, pulseCardRatingsView } from '@assistant/application/proactive-health';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { type Config, loadConfig, resetConfigForTest } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { googleCalendarOAuthConfig } from '@assistant/core/google-calendar-oauth';
import {
  assessProactiveCanaries,
  proactiveCanaryProblems,
} from '@assistant/core/proactive/pipeline-health';
import { nextRun, runDueSchedules } from '@assistant/core/workflow/schedules';
import {
  agents,
  ambientSnapshots,
  assertPostgresInstallationOwner,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  googleCalendarConnections,
  locationPings,
  messages,
  notificationPrefs,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedCostCardClaims,
  firestoreSavedPulseDeliveryClaims,
  readFirestoreCalendarReconnectCandidates,
} from '@assistant/firestore';
import {
  ASSISTANT_HEALTH_MONITOR_SCHEDULE,
  DAILY_BRIEFING,
  type ExecutionPersistence,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
  type PhoneCalendarSnapshotInput,
  PULSE_INTERVAL_MS,
  PULSE_SCHEDULE,
  type ScheduleRepository,
} from '@assistant/persistence';
import type { ApnsClient } from '@assistant/tools/modules/push';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssistantHealthMonitor } from '../../../packages/core/src/workflow/health-monitor.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import {
  drainPushNotificationOutbox,
  healthCanaryAdmission,
  notifyOwnerByPush,
  type PushChannelDeps,
} from '../../../packages/modules/src/push/channel.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const HOUR = 60 * 60_000;
const FIX = new Date('2026-11-18T08:00:00.000Z');
const fixtureEnvironment = {
  ASSISTANT_MODULES: 'calendar,sms',
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-id',
  GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
  GOOGLE_CALENDAR_OAUTH_CALLBACK_URL: 'https://example.test/api/oauth/google-calendar/callback',
  MCP_ENC_KEY: 'a'.repeat(64),
  TWILIO_ACCOUNT_SID: 'fixture-sid',
  TWILIO_AUTH_TOKEN: 'fixture-token',
  TWILIO_FROM_NUMBER: '+15550101111',
  OWNER_PHONE: '+15550102222',
};

let config: Config;
beforeEach(() => {
  resetConfigForTest();
  config = loadConfig(fixtureEnvironment);
});
afterEach(resetConfigForTest);

const source = { lat: '10.0', lng: '20.0', accuracyM: 30, source: 'shortcut', capturedAt: FIX };
const cachedWeather = {
  block: 'synthetic weather',
  flags: { has_weather: true },
  sources: {
    location: { capturedAt: FIX.toISOString() },
    weather: { fetchedAt: FIX.toISOString() },
  },
  computedAt: FIX,
};

interface SavedNotice {
  id: string;
  text: string;
  taskId: string | null;
  channelMessageId: string | null;
}

interface Fixture {
  owner: string;
  db: Db;
  persistence: ExecutionPersistence;
  schedule: ScheduleRepository;
  weather(): Promise<void>;
  mail(at: Date): Promise<() => Promise<unknown>>;
  prefs(start: number | null, end: number | null, cap: number | null): Promise<unknown>;
  google(state: GoogleCalendarConnectionState): Promise<void>;
  notifications(): Promise<SavedNotice[]>;
  verifyCalendarReconnectDelivery?(notice: SavedNotice): Promise<void>;
  close(): Promise<void>;
}

async function postgres(): Promise<Fixture> {
  const { db, close } = await createIsolatedTestDatabase();
  const owner = await assertPostgresInstallationOwner(db);
  await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, owner));
  return {
    owner,
    db,
    close,
    persistence: createPostgresExecutionPersistence(db),
    schedule: createPostgresScheduleRepository(db),
    async mail(at) {
      const id = randomUUID();
      await db.insert(emailIngest).values({
        id,
        agentId: owner,
        fromEmail: 'sender@example.test',
        channelMessageId: 'synthetic-canary-mail',
        createdAt: at,
        pipelineStage: 'pending_score',
      });
      return () => db.delete(emailIngest).where(eq(emailIngest.id, id));
    },
    prefs(quietStartMin, quietEndMin, ambientDailyCap) {
      const prefs = { quietStartMin, quietEndMin, ambientDailyCap };
      return db
        .insert(notificationPrefs)
        .values({ agentId: owner, ...prefs })
        .onConflictDoUpdate({ target: notificationPrefs.agentId, set: prefs });
    },
    async weather() {
      await db.insert(locationPings).values({ agentId: owner, ...source });
      await db.insert(ambientSnapshots).values({ agentId: owner, ...cachedWeather });
    },
    async google(state) {
      await db
        .insert(googleCalendarConnections)
        .values({ agentId: owner, state })
        .onConflictDoUpdate({
          target: googleCalendarConnections.agentId,
          set: { state },
        });
    },
    async notifications() {
      const rows = await db
        .select({
          id: messages.id,
          text: messages.text,
          taskId: messages.taskId,
          channelMessageId: messages.channelMessageId,
        })
        .from(messages)
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(and(eq(conversations.agentId, owner), eq(conversations.title, 'Notifications')));
      return rows;
    },
  };
}

async function firestore(): Promise<Fixture> {
  const store = emulatorStore();
  const owner = randomUUID();
  await seedBudget(store);
  await store
    .doc('agents', owner)
    .set({ id: owner, name: 'Synthetic owner', email: 'owner@example.test', timezone: 'UTC' });
  return {
    owner,
    db: new Proxy(
      {},
      {
        get: () => {
          throw new Error('Unexpected PostgreSQL access');
        },
      },
    ) as Db,
    persistence: createFirestoreExecutionPersistence(store, owner, {
      provider: 'synthetic',
      model: 'canaries',
      dimensions: 1536,
      revision: '1',
    }),
    schedule: new FirestoreScheduleRepository(store),
    async mail(at) {
      const id = randomUUID();
      const ref = store.doc('emailIngest', id);
      await ref.set({
        id,
        agentId: owner,
        fromEmail: 'sender@example.test',
        channelMessageId: 'synthetic-canary-mail',
        createdAt: at,
        pipelineStage: 'pending_score',
      });
      return () => ref.delete();
    },
    prefs(quietStartMin, quietEndMin, ambientDailyCap) {
      return store
        .doc('notificationPrefs', owner)
        .set({ agentId: owner, quietStartMin, quietEndMin, ambientDailyCap });
    },
    async weather() {
      const id = randomUUID();
      await store.doc('locationPings', id).set({ id, agentId: owner, ...source });
      await store.doc('ambientSnapshots', owner).set({ agentId: owner, ...cachedWeather });
    },
    async google(state) {
      await store.doc('googleCalendarConnections', owner).set({ id: owner, agentId: owner, state });
    },
    async notifications() {
      const notices = await store
        .collection('conversations')
        .where('agentId', '==', owner)
        .where('title', '==', 'Notifications')
        .limit(1)
        .get();
      const conversation = notices.docs[0];
      if (!conversation) return [];
      const rows = await store
        .collection('messages')
        .where('conversationId', '==', conversation.get('id'))
        .get();
      return rows.docs.map((row) => ({
        id: String(row.get('id')),
        text: String(row.get('text')),
        taskId: row.get('taskId') ?? null,
        channelMessageId: row.get('channelMessageId') ?? null,
      }));
    },
    async verifyCalendarReconnectDelivery(this: Fixture, { id, taskId, channelMessageId }) {
      const messageRef = store.doc('messages', id);
      const message = await messageRef.get();
      const createdAt = (message.get('createdAt') as { toDate(): Date }).toDate();
      const read = firestoreSavedPulseDeliveryClaims(store);
      const label = 'Calendar reconnect notices';
      const delivery = { label, delivered: 1, recordOnly: 0 };
      const day = 24 * HOUR;
      async function readKind(asOf: Date) {
        return (await savedPulseDeliveriesView(read, owner, asOf)).byKind.find(
          (row) => row.label === label,
        );
      }
      const asOf = new Date(+createdAt + 1);
      expect(await readKind(asOf)).toEqual(delivery);
      const claims = await read(owner, asOf);
      expect(claims).toEqual([
        {
          kind: 'calendar-reconnect',
          momentKey: expect.stringMatching(/^[a-f0-9]{64}$/),
          hasSavedNotice: true,
        },
      ]);
      const decisions = async (at = asOf) =>
        readFirestoreCalendarReconnectCandidates(store, owner, at, await read(owner, at));
      const published = { produced: 1, saved: 1, duplicate: 0, changed: 0 };
      expect(message.get('calendarReconnectFence')).toBeUndefined();
      expect(await decisions(createdAt)).toBeNull();
      expect(await decisions()).toEqual(published);
      expect(await decisions(new Date(+createdAt + day))).toEqual(published);
      // The second scheduled check is a duplicate. Once the original ages out,
      // no new saved notice can be claimed during the second window.
      expect(await decisions(new Date(+createdAt + day + 1))).toEqual({
        produced: 1,
        saved: 0,
        duplicate: 1,
        changed: 0,
      });
      expect(
        await readFirestoreCalendarReconnectCandidates(store, randomUUID(), asOf, []),
      ).toBeNull();
      const costCards = () => firestoreSavedCostCardClaims(store)(owner, asOf);
      expect((await costCards()).calendarReconnect).toEqual(claims);
      const costs = proactivePublishingCostsView(claims, []);
      expect(costs.byKind).toContainEqual({ label, saved: 1, shared: 0, unknown: 1 });
      expect(costs.publishingJobsByKind.some((row) => row.label === label)).toBe(false);
      expect(await readKind(createdAt)).toBeUndefined();
      expect(await readKind(new Date(+createdAt + day))).toEqual(delivery);
      expect(await readKind(new Date(+createdAt + day + 1))).toBeUndefined();
      expect(await read(randomUUID(), asOf)).toEqual([]);

      const data = message.data();
      if (!data || !taskId || !channelMessageId)
        throw new Error('Missing synthetic health publication');
      const chat = new FirestoreApplicationChatPersistence(store, owner);
      const ratings = new FirestorePulseCardRatingRepository(store);
      const target = {
        conversationId: data.conversationId,
        messageId: id,
        cardId: `calendar-reconnect:${id}`,
      };
      const choice = { operationId: randomUUID(), expectedRevision: 0, verdict: 'useful' as const };
      const readRatings = firestorePulseCardRatings(store);
      const after = new Date(Date.now() + 1);
      const feedback = async (at = after) =>
        (await pulseCardRatingsView(readRatings, owner, at))?.find((row) => row.label === label);
      const vote = () => pulseCardRating(chat, ratings, target, choice);
      const eligible = { label, eligible: 1, rated: 0, useful: 0 };
      expect(await feedback()).toEqual(eligible);
      expect(await ratings.rating({ ...target, agentId: randomUUID() }, choice)).toBeNull();
      expect(
        await pulseCardRating(chat, ratings, { ...target, cardId: randomUUID() }, choice),
      ).toBeNull();
      const result = await vote();
      expect(result).toMatchObject({
        receipt: { revision: 1, verdict: 'useful' },
        conflict: false,
      });
      expect(await vote()).toEqual(result);
      const op = randomUUID();
      const dismissed = await dismissPulseCard(chat, ratings, target, op);
      expect(dismissed?.operationId).toBe(op);
      expect(await dismissPulseCard(chat, ratings, target, op)).toEqual(dismissed);
      expect(
        await pulseCardRating(chat, new FirestorePulseCardRatingRepository(store), target),
      ).toMatchObject({
        receipt: { revision: 1, verdict: 'useful' },
        dismissal: dismissed,
      });
      expect(await feedback(asOf)).toEqual(eligible);
      expect(await feedback()).toEqual({ ...eligible, rated: 1, useful: 1, dismissed: 1 });
      expect(await feedback(new Date(+createdAt + day + 1))).toBeUndefined();
      for (const source of ['pulse', 'morning-stack'] as const) {
        expect(
          await readRatings({ agentId: owner, since: createdAt, until: after, limit: 20, source }),
        ).toEqual([]);
      }
      const ratingRef = store.doc('pulseCardRatings', id);
      const recorded = (await ratingRef.get()).data();
      if (!recorded) throw new Error('Missing Calendar rating');
      expect(JSON.stringify(recorded)).not.toContain(channelMessageId);
      for (const patch of [
        { publicationKey: randomUUID() },
        { revision: 0 },
        { taskId: randomUUID() },
        { deliveredAt: new Date(+createdAt + 1) },
      ]) {
        await ratingRef.update(patch);
        expect(await vote()).toBeNull();
        expect(await feedback()).toBeUndefined();
        await ratingRef.set(recorded);
      }
      await ratingRef.delete();
      expect(await vote()).toBeNull();
      expect(await feedback()).toBeUndefined();
      expect(await readKind(asOf)).toEqual(delivery);
      await ratingRef.set(recorded);
      const publications = async (at = asOf, activity = false) =>
        (await firestoreBriefingPublicationEvidence(store, activity)(owner, at)).reconnectCosts ??
        [];
      const priced = async () =>
        proactivePublishingCostsView(claims, await publications()).calendarReconnect;
      const noCalls = { saved: 1, known: 1, provenZero: 1, unknown: 0 };
      const evidence = await publications();
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        taskId,
        messageId: id,
        publicationKey: claims[0]?.momentKey,
        noModelDispatch: true,
      });
      expect(await publications(asOf, true)).toEqual(evidence);
      expect(await priced()).toMatchObject(noCalls);
      expect(proactivePublishingCostsView([], evidence).calendarReconnect.saved).toBe(0);
      expect(proactivePublishingCostsView(claims, evidence).byKind).not.toContainEqual(
        expect.objectContaining({ label }),
      );
      expect(await publications(createdAt)).toEqual([]);
      expect(await publications(new Date(+createdAt + day + 1))).toEqual([]);
      const fakeId = randomUUID();
      const fake = store.doc('proactiveMoments', fakeId);
      await fake.set({
        id: fakeId,
        agentId: owner,
        momentKey: 'unrelated',
        kind: 'calendar-reconnect',
        deliveredAt: createdAt,
      });
      expect(await read(owner, asOf)).toEqual(claims);
      await fake.delete();

      const copyId = randomUUID();
      await store.doc('messages', copyId).set({ ...data, id: copyId });
      expect(await readKind(asOf)).toEqual(delivery);
      expect((await costCards()).calendarReconnect).toEqual(claims);
      expect(await publications()).toEqual(evidence);
      await messageRef.update({ hiddenAt: createdAt });
      expect(await vote()).toBeNull();
      expect(await feedback()).toBeUndefined();
      expect(await publications()).toEqual([]);
      expect(await decisions()).toBeNull();
      expect((await costCards()).calendarReconnect).toEqual([]);
      expect(await readKind(asOf)).toBeUndefined();
      await messageRef.set(data);

      await messageRef.update({ text: 'Another health message' });
      expect(await publications()).toEqual([]);
      expect(await readKind(asOf)).toBeUndefined();
      await messageRef.set(data);
      await messageRef.update({ parts: [{ type: 'text', text: 'Another health message' }] });
      expect(await readKind(asOf)).toBeUndefined();
      await messageRef.set(data);

      const pointer = store.doc('messageChannelIds', channelMessageId);
      const originalPointer = (await pointer.get()).data();
      if (!originalPointer) throw new Error('Missing synthetic channel pointer');
      await pointer.update({ conversationId: randomUUID() });
      expect(await readKind(asOf)).toBeUndefined();
      await pointer.update({ conversationId: data.conversationId, messageId: copyId });
      expect(await vote()).toBeNull();
      expect(await feedback()).toBeUndefined();
      const copyRating = store.doc('pulseCardRatings', copyId);
      await copyRating.set({
        ...recorded,
        messageId: copyId,
        cardId: `calendar-reconnect:${copyId}`,
      });
      expect(await feedback()).toBeUndefined();
      await copyRating.delete();
      expect(await publications()).toEqual([]);
      await pointer.delete();
      expect(await readKind(asOf)).toBeUndefined();
      await pointer.set(originalPointer);

      const conversation = store.doc('conversations', message.get('conversationId'));
      await conversation.update({ archived: true, archivedAt: createdAt });
      expect(await feedback()).toBeUndefined();
      expect(await vote()).toBeNull();
      expect(await publications()).toEqual([]);
      expect(await readKind(asOf)).toBeUndefined();
      await conversation.update({ archived: false, archivedAt: null });
      expect(await feedback()).toEqual({ ...eligible, rated: 1, useful: 1, dismissed: 1 });
      await conversation.update({ agentId: randomUUID() });
      expect(await readKind(asOf)).toBeUndefined();
      await conversation.update({ agentId: owner });
      const marker = store.doc('notificationConversations', owner);
      await marker.update({ agentId: randomUUID() });
      expect(await readKind(asOf)).toBeUndefined();
      await marker.update({ agentId: owner });

      const taskRef = store.doc('tasks', taskId);
      const originalTask = (await taskRef.get()).data();
      if (!originalTask) throw new Error('Missing synthetic health task');
      for (const patch of [
        { status: 'running' },
        { 'calendarReconnectActivity.publication': null },
        { 'calendarReconnectActivity.publication.messageId': copyId },
        { 'calendarReconnectActivity.publication.occurrenceId': 'other' },
        { 'calendarReconnectActivity.publication.modelDispatch': 'unknown' },
        { 'calendarReconnectActivity.recordedAt': new Date(+createdAt - 1) },
      ]) {
        await taskRef.update(patch);
        expect(await vote()).toBeNull();
        expect(await feedback()).toBeUndefined();
        expect(await publications()).toEqual([]);
        expect(await readKind(asOf)).toEqual(delivery);
        await taskRef.set(originalTask);
      }
      for (const collection of ['costEvents', 'costReservations', 'modelCalls'] as const) {
        const key = randomUUID();
        const ref = store.doc(collection, key);
        await ref.set({ id: key, taskId: randomUUID() });
        expect(await priced()).toMatchObject(noCalls);
        await ref.update({ taskId });
        expect(await priced()).toMatchObject({ saved: 1, known: 0, provenZero: 0, unknown: 1 });
        await ref.delete();
      }
      expect(await priced()).toMatchObject(noCalls);
      for (const replacement of [
        { 'trigger.externalEventId': 'schedule:wrong:occurrence' },
        { 'trigger.payload.job': 'pulse.check' },
        { 'trigger.payload.occurrenceId': 'schedule:wrong:occurrence' },
        { 'trigger.agentId': randomUUID() },
        { parentTaskId: randomUUID() },
      ]) {
        await taskRef.update(replacement);
        expect(await decisions()).toBeNull();
        expect(await readKind(asOf)).toBeUndefined();
        await taskRef.set(originalTask);
      }
      await taskRef.update({ agentId: randomUUID() });
      expect(await readKind(asOf)).toBeUndefined();
      await taskRef.delete();
      expect(await readKind(asOf)).toBeUndefined();
      await taskRef.set(originalTask);
      expect(await readKind(asOf)).toEqual(delivery);
      await store.doc('messages', copyId).delete();

      for (const field of ['taskId', 'generation', 'outcome', 'key']) {
        await taskRef.update({ [`calendarReconnectActivity.${field}`]: randomUUID() });
        expect(await publications()).toEqual([]);
        expect(await decisions()).toBeNull();
        await taskRef.set(originalTask);
      }
      // Replaying an acknowledged write must not replace the original saved decision.
      const leaseToken = randomUUID();
      const append = (key: string, lease = leaseToken, check = taskId) =>
        this.persistence.messages.append({
          taskId: check,
          conversationId: data.conversationId,
          channelMessageId: key,
          role: 'assistant',
          origin: 'assistant',
          text: data.text,
          parts: data.parts,
          calendarReconnectFence: { agentId: owner, leaseToken: lease },
        });
      await taskRef.update({
        status: 'running',
        leaseToken,
        lockedUntil: new Date(Date.now() + 60_000),
      });
      await expect(append(channelMessageId, randomUUID())).rejects.toThrow(
        'Invalid scheduled Calendar check',
      );
      expect(await append(channelMessageId)).toBeUndefined();
      expect((await taskRef.get()).get('calendarReconnectActivity')).toEqual(
        originalTask.calendarReconnectActivity,
      );
      await taskRef.set(originalTask);
      // A different connection replaced the one checked immediately before publication.
      const staleKey = `calendar-reconnect:${owner}:${randomUUID()}`;
      const staleTask = randomUUID();
      const staleRef = store.doc('tasks', staleTask);
      const occurrence = `schedule:${originalTask.trigger.payload.scheduleId}:${new Date().toISOString()}`;
      await staleRef.set({
        ...originalTask,
        id: staleTask,
        status: 'running',
        leaseToken,
        lockedUntil: new Date(Date.now() + 60_000),
        calendarReconnectActivity: null,
        externalEventId: occurrence,
        trigger: {
          ...originalTask.trigger,
          externalEventId: occurrence,
          payload: { ...originalTask.trigger.payload, occurrenceId: occurrence },
        },
      });
      expect(await append(staleKey, leaseToken, staleTask)).toBeUndefined();
      await staleRef.update({ status: 'done' });
      expect((await store.doc('messageChannelIds', staleKey).get()).exists).toBe(false);
      expect(await this.notifications()).toHaveLength(1);
      const raceAt = new Date(Date.now() + 1);
      expect(await decisions(raceAt)).toEqual({ produced: 2, saved: 1, duplicate: 0, changed: 1 });
      await staleRef.delete();
      expect(await decisions(raceAt)).toEqual(published);

      // A full page plus one cannot masquerade as a complete set of decisions.
      const overflow = store.db.batch();
      const clearOverflow = store.db.batch();
      for (let i = 0; i < 500; i++) {
        const other = store.doc('tasks', randomUUID());
        overflow.set(other, {
          agentId: 'another-owner',
          calendarReconnectActivity: { recordedAt: createdAt },
        });
        clearOverflow.delete(other);
      }
      await overflow.commit();
      expect(await decisions()).toBeNull();
      await clearOverflow.commit();
      expect(await decisions()).toEqual(published);

      // Copies reuse the pointer. Distinct connections must stay within the read budget.
      const copies = Array.from({ length: 167 }, () => randomUUID());
      const batch = store.db.batch();
      const changeKeys = store.db.batch();
      const cleanup = store.db.batch();
      for (const key of copies) {
        const ref = store.doc('messages', key);
        batch.set(ref, { ...data, id: key });
        changeKeys.update(ref, { channelMessageId: `calendar-reconnect:${owner}:${key}` });
        cleanup.delete(ref);
      }
      await batch.commit();
      expect(await read(owner, asOf)).toEqual(claims);
      await changeKeys.commit();
      await expect(read(owner, asOf)).rejects.toThrow(
        'Calendar reconnect delivery read exceeded its bound',
      );
      expect(await costCards()).toEqual({ morning: [], school: [], calendarReconnect: null });
      await cleanup.commit();
    },
    close: () => disposeStore(store),
  };
}

function calendarConnection() {
  return {
    id: randomUUID(),
    credentialVersion: 1,
    accessTokenEncrypted: null,
    accessTokenExpiresAt: null,
    refreshLease: null,
    account: { subject: 'synthetic', email: 'owner@example.test' },
    refreshTokenEncrypted: 'sealed',
    scopes: [GOOGLE_CALENDAR_READ_SCOPE],
    status: 'connected' as const,
    connectedAt: FIX.toISOString(),
  };
}

async function seedPhone(f: Fixture) {
  const sharing = f.persistence.toolExecution?.phoneCalendarSharing;
  if (!sharing) throw new Error('Phone calendar persistence unavailable');
  const calendars = [{ id: 'personal', name: 'Personal', purpose: 'commitments' as const }];
  const publisherId = 'fixture-publisher';
  expect(
    await sharing.apply(
      f.owner,
      {
        command: 'enable',
        publisherId,
        expectedGeneration: 0,
        mutationId: 'fixture-enable',
        consentVersion: 1,
        calendars,
      },
      FIX,
    ),
  ).toMatchObject({ ok: true });
  const snapshot: PhoneCalendarSnapshotInput = {
    capturedAt: FIX.toISOString(),
    selectionRevision: 1,
    complete: true,
    truncated: false,
    timeZone: 'UTC',
    calendars,
    timeMin: new Date(FIX.getTime() - 24 * HOUR).toISOString(),
    timeMax: new Date(FIX.getTime() + 24 * HOUR).toISOString(),
    sourceAvailability: [{ calendarId: 'personal', status: 'available', complete: true }],
    events: [],
  };
  expect(
    await sharing.apply(
      f.owner,
      { command: 'snapshot', publisherId, expectedGeneration: 1, snapshot },
      FIX,
    ),
  ).toMatchObject({ ok: true });
  return {
    revoke: () =>
      sharing.apply(f.owner, { command: 'revoke', publisherId, expectedGeneration: 1 }, FIX),
    incomplete: (now: Date) =>
      sharing.apply(
        f.owner,
        {
          command: 'snapshot',
          publisherId,
          expectedGeneration: 1,
          snapshot: {
            ...snapshot,
            capturedAt: now.toISOString(),
            complete: false,
            truncated: true,
            sourceAvailability: [{ calendarId: 'personal', status: 'missing', complete: false }],
          },
        },
        now,
      ),
  };
}

for (const [driver, fixture] of [
  ['PostgreSQL', postgres],
  ['Firestore', firestore],
] as const) {
  describe(driver, () => {
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'warns about an idle revoked personal Calendar grant on the next scheduled health run',
      async () => {
        const f = await fixture();
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          const { googleCalendarConnection: repository, proactiveCanaries } = f.persistence;
          const oauth = googleCalendarOAuthConfig(config);
          if (!repository || !proactiveCanaries || !oauth)
            throw new Error('B1 requires configured Calendar and health repositories');
          const stamp = (time: string) => new Date(`2026-11-18T${time}Z`);
          vi.setSystemTime(stamp('07:44:00'));
          let provider: 'available' | 'revoked' | 'unavailable' = 'available';
          const fetcher = vi.fn<typeof fetch>(async (url, init) => {
            if (url === 'https://oauth2.googleapis.com/token') {
              if (init?.method !== 'POST' || !(init.body instanceof URLSearchParams))
                throw new Error('Unexpected synthetic token request');
              const grant = init.body.get('grant_type');
              if (grant === 'refresh_token' && provider !== 'available')
                return Response.json(
                  { error: 'invalid_grant' },
                  { status: provider === 'revoked' ? 400 : 503 },
                );
              return Response.json({
                access_token: 'synthetic-access',
                refresh_token: 'synthetic-refresh',
                token_type: 'Bearer',
                scope: `openid email ${GOOGLE_CALENDAR_READ_SCOPE}`,
                expires_in: 3600,
                id_token: 'synthetic-identity',
              });
            }
            if (
              url ===
                'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind' &&
              new Headers(init?.headers).get('Authorization') === 'Bearer synthetic-access'
            )
              return Response.json({ kind: 'calendar#calendarList' });
            throw new Error('B1 fixture rejected an unexpected provider request');
          });
          vi.stubGlobal('fetch', fetcher);
          const service = createGoogleCalendarConnectionService({
            repository,
            config: oauth,
            verifyIdentity: async () => ({
              sub: 'synthetic-account',
              email: 'owner@example.test',
              email_verified: true,
              nonce: (await repository.get(f.owner))?.flow?.nonce,
            }),
          });
          const authorize = async (deny = false) => {
            const flow = await service.connect(f.owner);
            const state = new URL(flow.authorizationUrl).searchParams.get('state');
            if (!state) throw new Error('Missing synthetic consent state');
            const result = await service.callback(
              new URLSearchParams({
                state,
                ...(deny ? { error: 'access_denied' } : { code: 'synthetic-code' }),
              }),
            );
            expect(result.accepted).toBe(!deny);
            return service.flow(f.owner, flow.flowId);
          };

          const schedule = ASSISTANT_HEALTH_MONITOR_SCHEDULE;
          const firstTick = nextRun(schedule.cron, 'UTC', new Date());
          expect(firstTick).toEqual(stamp('07:45:00'));
          await f.schedule.ensure({ ...schedule, agentId: f.owner, nextRunAt: firstTick });
          const pulse = await f.schedule.ensure({
            name: PULSE_SCHEDULE,
            agentId: f.owner,
            cron: '*/20 * * * *',
            nextRunAt: null,
            taskTemplate: { job: 'pulse.check' },
          });
          await f.schedule.setOwnerEnabled(f.owner, pulse.id, false);
          const briefing = await f.schedule.ensure({
            name: 'daily-briefing',
            agentId: f.owner,
            cron: '45 7 * * *',
            nextRunAt: null,
            taskTemplate: { job: 'briefing.compose' },
          });
          await f.schedule.setOwnerEnabled(f.owner, briefing.id, false);
          const policy = f.persistence.nudgePolicy;
          if (!policy) throw new Error('B1 requires the health push policy');
          const owner = { id: f.owner, name: 'Synthetic owner', timezone: 'UTC' };
          const send = vi.fn(async () => ({ ok: true, status: 200 }));
          const channel: PushChannelDeps = {
            apns: { configured: () => true, send } as unknown as ApnsClient,
            devices: {
              listActive: async () => [{ token: 'a'.repeat(64), environment: 'sandbox' }],
              invalidate: async () => undefined,
            },
            owner: async () => owner,
            notificationOutbox: f.persistence.notificationOutbox,
            admitHealthCanary: healthCanaryAdmission(async () => owner, policy, proactiveCanaries),
          };
          const push = vi.fn<NonNullable<ExecutorDeps['notifyOwner']>>((notice) =>
            notifyOwnerByPush(channel, notice),
          );
          const unavailable = new Proxy(
            {},
            {
              get: () => {
                throw new Error('Health job must run without model or tool calls');
              },
            },
          );
          const tick = async (time: string) => {
            const now = stamp(time);
            vi.setSystemTime(now);
            const fired = await runDueSchedules(f.schedule, 'UTC', { now });
            const healthTask = fired.find((row) => row.schedule === schedule.name);
            if (!healthTask) throw new Error('Health job was not scheduled');
            expect(
              await executeTask(
                {
                  db: f.db,
                  router: unavailable as ExecutorDeps['router'],
                  dispatcher: unavailable as ExecutorDeps['dispatcher'],
                  persistence: f.persistence,
                  notifyOwner: push,
                },
                healthTask.taskId,
              ),
            ).toMatchObject({ outcome: 'done' });
            return { now, taskId: healthTask.taskId };
          };
          const phone = () => proactiveCanaryView(proactiveCanaries, f.owner, new Date());
          await runDueSchedules(f.schedule, 'UTC', { now: new Date(), isJobEnabled: () => false });

          const signedIn = await authorize();
          expect(signedIn).toMatchObject({
            state: 'connected',
            account: { subject: 'synthetic-account' },
          });
          provider = 'unavailable';
          await tick('07:45:00');
          expect(await service.status(f.owner)).toMatchObject({
            state: 'provider_unavailable',
            account: signedIn?.account,
            connectionId: signedIn?.connectionId,
          });
          expect(await phone()).toMatchObject({
            canaries: { googleCalendar: { state: 'unavailable' } },
            warnings: ['Google Calendar: unavailable.'],
          });
          expect(await f.notifications()).toEqual([]);

          provider = 'available';
          await tick('08:15:00');
          expect((await phone()).canaries.googleCalendar.state).toBe('connected');
          expect((await phone()).warnings).toEqual([]);

          const revokedAt = stamp('08:15:01');
          vi.setSystemTime(revokedAt);
          provider = 'revoked';
          fetcher.mockClear();
          expect((await phone()).canaries.googleCalendar.state).toBe('connected');
          expect(fetcher).not.toHaveBeenCalled();

          const firing = await tick('08:45:00');
          expect(firing.now.getTime() - revokedAt.getTime()).toBe(29 * 60_000 + 59_000);
          expect(fetcher).toHaveBeenCalledTimes(1);
          const warning = 'Google Calendar access expired. Reconnect in Google Calendar settings.';
          expect(await phone()).toMatchObject({
            canaries: { googleCalendar: { state: 'expired' } },
            warnings: [warning],
          });
          const history = await f.notifications();
          expect(history).toEqual([
            {
              id: expect.any(String),
              text: warning,
              taskId: firing.taskId,
              channelMessageId: `calendar-reconnect:${f.owner}:${signedIn?.connectionId}`,
            },
          ]);
          expect(await service.status(f.owner)).toMatchObject({
            state: 'reconnect_required',
            account: signedIn?.account,
            connectionId: signedIn?.connectionId,
          });

          vi.setSystemTime(stamp('08:46:00'));
          expect(await authorize(true)).toMatchObject({
            state: 'reconnect_required',
            account: signedIn?.account,
            connectionId: signedIn?.connectionId,
            flow: { outcome: 'denied' },
          });
          expect((await phone()).warnings).toEqual([warning]);
          await tick('09:15:00');
          expect(fetcher).toHaveBeenCalledTimes(1);
          expect(await f.notifications()).toEqual(history);
          const [calendarReconnect] = history;
          if (!calendarReconnect) throw new Error('Missing saved Calendar reconnect notice');
          await f.verifyCalendarReconnectDelivery?.(calendarReconnect);
          expect(push).toHaveBeenCalledTimes(3);
          expect(send).toHaveBeenCalledOnce();
          for (const [notice] of push.mock.calls)
            expect(notice).toMatchObject({
              purpose: 'health-canary',
              deliveryKey: 'health-canary:2026-11-18',
            });

          vi.setSystemTime(stamp('09:16:00'));
          provider = 'available';
          const replacement = await authorize();
          expect(replacement).toMatchObject({
            state: 'connected',
            account: signedIn?.account,
            capabilities: { calendarRead: true },
          });
          expect(replacement?.connectionId).not.toBe(signedIn?.connectionId);
          expect((await phone()).warnings).toEqual([]);
          await tick('09:45:00');
          expect((await phone()).canaries.googleCalendar.state).toBe('connected');
          expect(await f.notifications()).toEqual(history);
          expect(push).toHaveBeenCalledTimes(3);
          expect(await service.disconnect(f.owner)).toMatchObject({
            state: 'disconnected',
            account: null,
          });
          fetcher.mockClear();
          await tick('10:15:00');
          expect(fetcher).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
          vi.useRealTimers();
          await f.close();
        }
      },
      90_000,
    );

    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'saves one actionable reconnect notice per Calendar grant across outages and lost receipts',
      async () => {
        const f = await fixture();
        try {
          const canaries = f.persistence.proactiveCanaries;
          const google = f.persistence.googleCalendarConnection;
          if (!canaries || !google) throw new Error('Missing Calendar repositories');
          const saveRevokedGrant = () =>
            f.google({
              version: 1,
              adopted: true,
              ownerId: f.owner,
              revision: 1,
              flow: null,
              connection: { ...calendarConnection(), status: 'reconnect_required' },
            });
          const run = async (persistence = f.persistence) => {
            const { task } = await persistence.tasks.createTask({
              agentId: f.owner,
              title: 'Synthetic health check',
              type: 'scheduled',
              trust: 'assistant',
              trigger: { source: 'schedule', payload: { job: 'health.monitor' } },
            });
            return (
              await executeTask(
                {
                  db: f.db,
                  persistence,
                  router: {} as ExecutorDeps['router'],
                  dispatcher: {} as ExecutorDeps['dispatcher'],
                },
                task.id,
              )
            ).outcome;
          };
          const warning = 'Google Calendar access expired. Reconnect in Google Calendar settings.';
          const notificationTexts = async () => (await f.notifications()).map(({ text }) => text);
          await saveRevokedGrant();
          expect(
            await run({
              ...f.persistence,
              proactiveCanaries: {
                ...canaries,
                google: {
                  get: async () => {
                    throw new Error('Synthetic reader outage');
                  },
                },
              },
            }),
          ).toBe('done');
          expect(await notificationTexts()).toEqual([]);

          for (const alreadySaved of [false, true]) {
            expect(
              await run({
                ...f.persistence,
                messages: {
                  kind: 'message-repository',
                  async append(input) {
                    if (input.text !== warning) return f.persistence.messages.append(input);
                    if (alreadySaved) await f.persistence.messages.append(input);
                    throw new Error('Synthetic write or acknowledgement failure');
                  },
                },
              }),
            ).toBe('failed');
            expect(await notificationTexts()).toEqual(alreadySaved ? [warning] : []);
          }
          expect(await Promise.all([run(), run()])).toEqual(['done', 'done']);
          expect(await notificationTexts()).toEqual([warning]);

          await google.disconnect(f.owner);
          expect((await google.get(f.owner))?.connection).toBeNull();
          expect(await run()).toBe('done');
          expect(await notificationTexts()).toEqual([warning]);
          await saveRevokedGrant();
          expect(await run()).toBe('done');
          expect(await notificationTexts()).toEqual([warning, warning]);
        } finally {
          await f.close();
        }
      },
      90_000,
    );

    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'checks the local connection, phone and weather freshness and the reserved SMS quota',
      async () => {
        const f = await fixture();
        try {
          const repo = f.persistence.proactiveCanaries;
          if (!repo) throw new Error('Canary repository unavailable');
          const at = (ms: number) => new Date(FIX.getTime() + ms);
          const assess = (ms = 0) => assessProactiveCanaries(repo, f.owner, config, at(ms));
          expect(await assess()).toMatchObject({
            googleCalendar: { state: 'not_configured' },
            phoneCalendar: { state: 'not_configured' },
            weather: { state: 'not_configured' },
            urgentSms: { state: 'within_limit', attempts: 0, limit: 3 },
          });
          const missingPulse = await assessProactiveCanaries(
            { ...repo, pulse: async () => ({ schedule: null, completedAt: null }) },
            f.owner,
            config,
            FIX,
          );
          expect(missingPulse.pulse).toEqual({ state: 'missing' });
          expect(proactiveCanaryProblems(missingPulse)).toContainEqual({
            key: 'pulse',
            detail: 'Pulse schedule is missing.',
          });
          const observerConfig = {
            ...config,
            TWILIO_AUTH_TOKEN: '',
            GOOGLE_OAUTH_CLIENT_SECRET: '',
          };
          const observe = () =>
            assessProactiveCanaries(repo, f.owner, observerConfig, FIX, 'observer');
          expect(await observe()).toMatchObject({
            googleCalendar: { state: 'unverified' },
            urgentSms: { state: 'unverified' },
          });
          const phone = await seedPhone(f);
          await f.weather();
          const connection = calendarConnection();
          const google = {
            version: 1 as const,
            adopted: true,
            ownerId: f.owner,
            revision: 1,
            connection,
            flow: null,
          };
          await f.google(google);
          const sms = f.persistence.smsChannel;
          if (!sms) throw new Error('SMS persistence unavailable');
          for (let i = 1; i <= 3; i++) {
            expect(
              await sms.reserveProactiveAttempt(
                f.owner,
                `sms-attempt:${String(i).repeat(64)}`,
                FIX,
              ),
            ).toBe('reserved');
          }
          expect(await assess()).toMatchObject({
            googleCalendar: { state: 'connected' },
            phoneCalendar: { state: 'fresh' },
            weather: { state: 'fresh' },
            urgentSms: { state: 'at_limit', attempts: 3, limit: 3 },
          });
          expect(await observe()).toMatchObject({
            googleCalendar: { state: 'connected' },
            urgentSms: { state: 'at_limit', attempts: 3 },
          });
          expect((await assess(90 * 60_000)).weather.state).toBe('expired');
          expect((await assess(24 * HOUR - 1)).phoneCalendar.state).toBe('fresh');
          expect(await assess(24 * HOUR)).toMatchObject({
            phoneCalendar: { state: 'expired' },
            urgentSms: { state: 'within_limit', attempts: 0 },
          });
          await f.google({
            ...google,
            connection: { ...connection, status: 'reconnect_required' },
          });
          expect(await phone.incomplete(at(HOUR))).toMatchObject({ ok: true });
          expect((await assess(HOUR)).phoneCalendar).toEqual({
            state: 'incomplete',
            observedAt: at(HOUR).toISOString(),
          });
          await phone.revoke();
          expect(await assess()).toMatchObject({
            googleCalendar: { state: 'expired' },
            phoneCalendar: { state: 'disabled' },
          });
        } finally {
          await f.close();
        }
      },
      90_000,
    );

    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'counts a completed quiet scheduled pulse and ignores a completion without a run',
      async () => {
        const f = await fixture();
        try {
          const repo = f.persistence.proactiveCanaries;
          if (!repo) throw new Error('Canary repository unavailable');
          await f.schedule.ensure({
            name: PULSE_SCHEDULE,
            agentId: f.owner,
            enabled: true,
            cron: '*/20 * * * *',
            nextRunAt: null,
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const { schedule } = await repo.pulse(f.owner);
          if (!schedule) throw new Error('Pulse schedule missing');
          const makeTask = () =>
            f.persistence.tasks.createTask({
              agentId: f.owner,
              type: 'scheduled',
              trust: 'assistant',
              trigger: {
                source: 'schedule',
                payload: { job: 'pulse.check', schedule: PULSE_SCHEDULE, scheduleId: schedule.id },
              },
            });
          const unavailable = new Proxy(
            {},
            {
              get: () => {
                throw new Error('Unexpected model or tool');
              },
            },
          );
          const deps = {
            db: f.db,
            persistence: f.persistence,
            router: unavailable,
            dispatcher: unavailable,
          } as ExecutorDeps;
          const skipped = await makeTask();
          await executeTask(
            { ...deps, jobUnavailable: () => 'synthetic runtime unavailable' },
            skipped.task.id,
          );
          expect((await repo.pulse(f.owner)).completedAt).toBeNull();
          const quiet = await makeTask();
          const result = await executeTask(deps, quiet.task.id);
          expect(result).toMatchObject({ outcome: 'done', detail: 'pulse: quiet (no-candidates)' });
          const { completedAt } = await repo.pulse(f.owner);
          if (!completedAt) throw new Error('Pulse receipt missing');
          const at = (ms: number) => new Date(completedAt.getTime() + ms);
          expect(
            (await assessProactiveCanaries(repo, f.owner, config, at(PULSE_INTERVAL_MS - 1))).pulse
              .state,
          ).toBe('fresh');
          expect(
            (await assessProactiveCanaries(repo, f.owner, config, at(PULSE_INTERVAL_MS))).pulse
              .state,
          ).toBe('overdue');
          const monitor = (now: Date) =>
            runAssistantHealthMonitor(
              {
                db: f.db,
                health: f.persistence.assistantHealth,
                canaries: repo,
              },
              { agentId: f.owner, now },
            );
          expect(await monitor(at(PULSE_INTERVAL_MS - 1))).toMatchObject({
            signals: [],
            notified: false,
          });
          expect(await monitor(at(PULSE_INTERVAL_MS))).toMatchObject({
            signals: ['Pulse: overdue.'],
            notified: true,
          });
          expect(await monitor(at(PULSE_INTERVAL_MS + 10 * 60_000))).toMatchObject({
            signals: ['Pulse: overdue.'],
            notified: false,
          });
        } finally {
          await f.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'shares one private push per owner-local day and rechecks policy and recovery on retries',
      async () => {
        const f = await fixture();
        try {
          const repo = f.persistence.proactiveCanaries;
          const policy = f.persistence.nudgePolicy;
          if (!repo || !policy) throw new Error('Canary and nudge stores required');
          await f.schedule.ensure({
            name: PULSE_SCHEDULE,
            agentId: f.owner,
            enabled: true,
            cron: '*/20 * * * *',
            nextRunAt: null,
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const pulse = (await repo.pulse(f.owner)).schedule;
          if (pulse) await f.schedule.setOwnerEnabled(f.owner, pulse.id, false);
          // PostgreSQL seeds a briefing schedule at real time, after the test clock.
          const briefing = await f.schedule.getByName(f.owner, DAILY_BRIEFING);
          if (briefing) await f.schedule.setOwnerEnabled(f.owner, briefing.id, false);
          const owner = { id: f.owner, name: 'Private name', timezone: 'America/Los_Angeles' };
          const first = new Date('2026-11-19T07:58:00.000Z');
          const at = (minutes: number) => new Date(first.getTime() + minutes * 60_000);
          const send = vi.fn(
            async (_alert: unknown): Promise<{ ok: boolean; status: number }> => ({
              ok: true,
              status: 200,
            }),
          );
          const channel: PushChannelDeps = {
            apns: { configured: () => true, send } as unknown as ApnsClient,
            devices: {
              listActive: async () => [{ token: 'a'.repeat(64), environment: 'sandbox' }],
              invalidate: async () => undefined,
            },
            owner: async () => owner,
            notificationOutbox: f.persistence.notificationOutbox,
            admitHealthCanary: healthCanaryAdmission(async () => owner, policy, repo),
          };
          let held = 0.999999;
          const run = async (now: Date) => {
            vi.setSystemTime(now);
            return runAssistantHealthMonitor(
              {
                db: f.db,
                health: f.persistence.assistantHealth,
                canaries: repo,
                readTotals: async () => ({
                  ...(await f.persistence.costs.totals()),
                  dailyHeldUsd: held,
                  dailyLimitUsd: 4,
                }),
                ownerTimeZone: async () => owner.timezone,
                notifyOwner: (notice) => notifyOwnerByPush(channel, notice),
              },
              { agentId: f.owner, now },
            );
          };
          const drain = async (now: Date) => {
            vi.setSystemTime(now);
            return drainPushNotificationOutbox(channel, now);
          };
          expect((await run(at(-1))).signals).toEqual([]);
          expect(send).not.toHaveBeenCalled();
          held = 1;
          expect((await run(first)).signals).toEqual([
            'Budget holds reached 25% of the daily spending cap.',
          ]);
          expect(send).toHaveBeenCalledOnce();
          const eraseMail = await f.mail(at(-8 * 60));
          held = 2;
          expect((await run(at(1))).signals).toEqual(
            expect.arrayContaining([
              expect.stringContaining('Mail processing'),
              'Budget holds exceed 25% of the daily spending cap.',
            ]),
          );
          expect(send).toHaveBeenCalledOnce();
          expect(send).toHaveBeenLastCalledWith(
            expect.objectContaining({
              title: 'Assistant',
              body: 'Assistant needs attention. Open the app to review.',
              expiresAt: 0,
              data: { route: 'settings', section: 'noticing', agentId: f.owner },
            }),
          );

          // The previous two probes share a civil day despite the UTC date.
          // After the owner's midnight a new leg may send, but a later quiet
          // window must block the worker from retrying a definite rejection.
          send.mockResolvedValueOnce({ ok: false, status: 503 });
          await run(at(2));
          expect(send).toHaveBeenCalledTimes(2);
          await f.prefs(0, 60, null);
          await drain(at(3));
          expect(send).toHaveBeenCalledTimes(2);
          await f.prefs(null, null, null);

          // A red observation on a third day can create a retryable leg. Once
          // recovery is observed, the worker drops that pending push.
          send.mockResolvedValueOnce({ ok: false, status: 503 });
          await run(at(2 + 24 * 60));
          expect(send).toHaveBeenCalledTimes(3);
          await eraseMail();
          held = 0;
          expect((await run(at(2 + 24 * 60))).signals).toEqual([]);
          await drain(at(3 + 24 * 60));
          expect(send).toHaveBeenCalledTimes(3);

          const fourthDay = 2 + 2 * 24 * 60;
          held = 2;
          await f.prefs(null, null, 2);
          send.mockResolvedValueOnce({ ok: false, status: 503 });
          await run(at(fourthDay));
          expect(send).toHaveBeenCalledTimes(4);
          // A different ambient reservation fills the second slot. If the
          // owner lowers the cap before the retry, the retry is held.
          expect(await policy.evaluate(owner, { urgency: 'ambient', now: at(fourthDay) })).toEqual({
            deliver: true,
          });
          await f.prefs(null, null, 1);
          await drain(at(fourthDay + 1));
          expect(send).toHaveBeenCalledTimes(4);

          const fifthDay = fourthDay + 24 * 60;
          const admission = channel.admitHealthCanary;
          if (!admission) throw new Error('Health policy unavailable');
          channel.admitHealthCanary = vi
            .fn(admission)
            .mockRejectedValueOnce(new Error('Synthetic policy read failure'));
          await f.prefs(null, null, null);
          await run(at(fifthDay));
          expect(send).toHaveBeenCalledTimes(4);
          await drain(at(fifthDay + 1));
          expect(send).toHaveBeenCalledTimes(5);
        } finally {
          vi.useRealTimers();
          await f.close();
        }
      },
      90_000,
    );
  });
}
