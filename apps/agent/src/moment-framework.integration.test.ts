import { randomUUID } from 'node:crypto';
import { getChatConversationView, pulseCardRating } from '@assistant/application/chat';
import { resetConfigForTest } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  commitments,
  conversations,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresPulseCardRatingRepository,
  createPostgresScheduleRepository,
  createPostgresSettingsRepository,
  type Db,
  googleCalendarConnections,
  googleHouseholdCalendarChoices,
  messages,
  postgresSavedPulseDeliveryClaims,
  proactiveMoments,
  pulseMailFeedback,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  FirestoreSettingsRepository,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import {
  awarenessTaskSchedule,
  calendarConflictInterruptKey,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  DAILY_BRIEFING,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
  inMomentHorizon,
  momentReceiptId,
  PROACTIVE_AWARENESS_SCHEDULE,
  type Records,
  type SavedMessageNotificationTarget,
  savedMorningStackParts,
  scoreMoment,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { codeJobName, runCodeJob } from '../../../packages/core/src/memory/jobs.js';
import { toSnapshotRow } from '../../../packages/core/src/proactive/calendar-diff.js';
import {
  type PulseAuditReadback,
  type PulseDeps,
  postgresPulseRepository,
  runPulse,
} from '../../../packages/core/src/proactive/pulse.js';
import {
  type BriefingCalendarEvent,
  runBriefing,
} from '../../../packages/core/src/workflow/briefing.js';
import {
  findConflicts,
  morningCalendarConflictKey,
} from '../../../packages/core/src/workflow/calendar-conflicts.js';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { capturePush, replayAmbientSleepAdmission } from './capture-push.fixture.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const START = Date.parse('2030-04-01T12:00:00Z');
const HOUR = 3_600_000;
const SPACE = { provider: 'synthetic', model: 'deadline', dimensions: 1536, revision: '1' };

describe('D1 moment framework', () => {
  it('multiplies the five factors without letting a zero become eligible', () => {
    const factors = {
      consequence: 3,
      urgency: 0.5,
      confidence: 0.75,
      novelty: 1,
      preference: 0.5,
    } as const;
    expect(scoreMoment(factors)).toBe(0.5625);
    for (const key of Object.keys(factors)) expect(scoreMoment({ ...factors, [key]: 0 })).toBe(0);
    for (const key of Object.keys(factors)) {
      for (const value of [-1, NaN, Infinity, 4]) {
        expect(scoreMoment({ ...factors, [key]: value })).toBe(0);
      }
    }
    expect(scoreMoment({ ...factors, consequence: 1.5 as 1 })).toBe(0);
    expect(inMomentHorizon(new Date(START + 6 * HOUR + 1), new Date(START), 'interrupt')).toBe(
      false,
    );
    expect(inMomentHorizon(new Date(START + 14 * 24 * HOUR + 1), new Date(START), 'digest')).toBe(
      false,
    );
  });

  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `saves an exact day-of Calendar conflict through scheduled Pulse on ${driver}`,
      async () => {
        let now = new Date('2030-04-03T06:20:00Z');
        const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
        const db = isolated?.db ?? (undefined as unknown as Db);
        const store = driver === 'firestore' ? emulatorStore(() => now) : null;
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          const setClock = (when: string) => {
            now = new Date(when);
            vi.setSystemTime(now);
          };
          setClock(now.toISOString());
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
          resetConfigForTest();
          const agentId = store ? randomUUID() : await assertPostgresInstallationOwner(db);
          const owner = {
            id: agentId,
            name: 'Fixture Owner',
            email: 'owner@example.test',
            timezone: 'America/Los_Angeles',
            workspacePrefix: 'd1-conflict',
          };
          if (store) await store.doc('agents', agentId).set(encodeRecord(owner));
          else {
            await db.update(agents).set({ timezone: owner.timezone }).where(eq(agents.id, agentId));
            await db.delete(schedules).where(eq(schedules.agentId, agentId));
          }
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, SPACE)
            : createPostgresExecutionPersistence(db);
          const settings = store
            ? new FirestoreSettingsRepository(store, agentId)
            : createPostgresSettingsRepository(db);
          const scheduler = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const connectionId = randomUUID();
          const calendarId = 'fictional-selected-detail';
          let revision = randomUUID();
          const choice = { id: calendarId, purpose: 'household' as const };
          const selection = { connectionId, revision, choices: [choice] };
          const connection: GoogleCalendarConnectionState = {
            version: 1,
            adopted: true,
            ownerId: agentId,
            revision: 1,
            flow: null,
            connection: {
              id: connectionId,
              credentialVersion: 0,
              status: 'connected',
              account: { subject: 'fictional-owner', email: owner.email },
              scopes: [GOOGLE_CALENDAR_READ_SCOPE],
              connectedAt: now.toISOString(),
              refreshLease: null,
              refreshTokenEncrypted: 'fixture',
              accessTokenEncrypted: null,
              accessTokenExpiresAt: null,
            },
          };
          if (store) {
            await store
              .doc('googleCalendarConnections', agentId)
              .set(encodeRecord({ agentId, state: connection }));
            await store
              .doc('googleHouseholdCalendarChoices', agentId)
              .set(encodeRecord({ agentId, settings: selection }));
          } else {
            await db.insert(googleCalendarConnections).values({ agentId, state: connection });
            await db
              .insert(googleHouseholdCalendarChoices)
              .values({ agentId, settings: selection });
          }
          const changeChoice = async (purpose: 'household' | 'ignore') => {
            const next = randomUUID();
            expect(
              await persistence.googleCalendarConnection?.saveHousehold(
                agentId,
                connectionId,
                revision,
                {
                  revision: next,
                  choices: [{ id: calendarId, purpose }],
                },
              ),
            ).toBe(true);
            revision = next;
          };
          const makePair = (overlap: string, id: string): BriefingCalendarEvent[] =>
            [-30, 0].map((offset, index) => ({
              calendarId,
              calendar: 'Fictional private Calendar',
              eventId: `${id}-${index}`,
              start: new Date(Date.parse(overlap) + offset * 60_000).toISOString(),
              end: new Date(Date.parse(overlap) + (offset + 60) * 60_000).toISOString(),
              summary: index ? 'Fictional orientation' : 'Private appointment',
              visibility: index ? 'public' : 'private',
              allDay: false,
              status: 'confirmed',
              blocksTime: true,
              ownerParticipation: {
                status: 'accepted',
                basis: 'attendee-email',
                identityVerified: true,
              },
            }));
          let pair = makePair('2030-04-03T08:00:00Z', 'other-local-day');
          let complete = true;
          let alterRecheck: (() => Promise<BriefingCalendarEvent[]>) | undefined;
          let reads = 0;
          const pulseConflictCalendarReader: NonNullable<PulseDeps['pulseConflictCalendarReader']> =
            vi.fn(async ({ agentId: scope, timeMin, timeMax }) => {
              expect(scope).toBe(agentId);
              expect(+timeMax - +timeMin).toBe(6 * HOUR);
              const observed = { connectionId, revision };
              const events = ++reads === 2 && alterRecheck ? await alterRecheck() : pair;
              return { events, complete, selection: observed };
            });
          const phonePayloads: string[] = [];
          const policy = persistence.nudgePolicy;
          if (!policy) throw new Error('Missing ordinary nudge policy');
          const apns = capturePush(phonePayloads);
          const notifyOwner = policyGatedOutOfBand(policy, async () => owner, {
            notifyOwner: (input) =>
              notifyOwnerByPush(
                {
                  apns,
                  owner: async () => owner,
                  devices: {
                    listActive: async () => [{ token: 'fictional-device', environment: 'sandbox' }],
                    invalidate: async () => {},
                  },
                  notificationOutbox: persistence.notificationOutbox,
                  admitAmbientSleepWindow: replayAmbientSleepAdmission(policy, owner, () => now),
                },
                input,
              ),
            notifyApprovals: async () => {},
          }).notifyOwner;
          await scheduler.ensure({
            agentId,
            name: 'pulse',
            nextRunAt: now,
            cron: '*/20 * * * *',
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const run = async (when: string) => {
            setClock(when);
            reads = 0;
            const occurrence = (await runScheduleBatch(scheduler, owner.timezone, { now })).find(
              ({ schedule }) => schedule === 'pulse',
            );
            if (!occurrence) throw new Error('Missing ordinary scheduled Pulse occurrence');
            const task = await persistence.tasks.getTask(occurrence.taskId);
            if (!task) throw new Error('Missing scheduled Pulse task');
            const runtime: ExecutorDeps = {
              db,
              persistence,
              router: {} as ExecutorDeps['router'],
              dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
              pulseConflictCalendarReader,
              notifyOwner,
            };
            const result = await executeTask(runtime, task.id);
            expect(result.outcome, result.detail).toBe('done');
            return { task, summary: result.detail };
          };
          const ledger = async () =>
            store
              ? (
                  await store
                    .collection('proactiveMoments')
                    .where('kind', '==', 'conflict-proposal')
                    .get()
                ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
              : db
                  .select()
                  .from(proactiveMoments)
                  .where(eq(proactiveMoments.kind, 'conflict-proposal'));
          expect((await run('2030-04-03T06:20:00Z')).summary).toContain('no-candidates');
          expect(reads).toBe(0);
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
          resetConfigForTest();
          expect((await run('2030-04-03T06:40:00Z')).summary).toContain('no-candidates');
          expect(reads).toBe(1);
          pair = makePair('2030-04-03T19:00:00Z', 'verified-conflict');
          const [matching] = findConflicts(pair, owner.timezone);
          const pairKey = matching && morningCalendarConflictKey(matching);
          if (!pairKey) throw new Error('Missing accepted pair');
          const key = calendarConflictInterruptKey(pairKey);
          expect((await run('2030-04-03T12:40:00Z')).summary).toContain('no-candidates');
          complete = false;
          expect((await run('2030-04-03T13:00:00Z')).summary).toContain('no-candidates');
          complete = true;
          pair[1]!.ownerParticipation = {
            status: 'declined',
            basis: 'attendee-email',
            identityVerified: true,
          };
          expect((await run('2030-04-03T13:20:00Z')).summary).toContain('no-candidates');
          pair = makePair('2030-04-03T19:00:00Z', 'verified-conflict');
          alterRecheck = async () => makePair('2030-04-03T21:00:00Z', 'verified-conflict');
          expect((await run('2030-04-03T13:40:00Z')).summary).toContain('no-candidates');
          alterRecheck = async () => {
            await changeChoice('ignore');
            return pair;
          };
          expect((await run('2030-04-03T14:00:00Z')).summary).toContain('stale-source');
          expect(reads).toBe(2);
          alterRecheck = undefined;
          await changeChoice('household');
          await settings.patchPulseKindPreferences(agentId, { 'event-lead': false });
          expect((await run('2030-04-03T14:20:00Z')).summary).toContain('no-candidates');
          expect(reads).toBe(0);
          expect(await ledger()).toEqual([]);
          expect(phonePayloads).toEqual([]);
          await settings.patchPulseKindPreferences(agentId, { 'event-lead': true });
          const delivered = await run('2030-04-03T14:40:00Z');
          expect(delivered.summary).toContain('conflict-proposal delivered + pinged');
          expect(reads).toBe(2);
          expect(await ledger()).toEqual([
            expect.objectContaining({
              agentId,
              momentKey: key,
              kind: 'conflict-proposal',
              pinged: true,
            }),
          ]);
          expect(phonePayloads).toHaveLength(1);
          const wire = JSON.parse(phonePayloads[0]!) as {
            aps: { category: string };
            route: string;
            agentId: string;
            conversationId: string;
            messageId: string;
            messageKind: 'pulse-review';
          };
          expect(wire).toMatchObject({
            aps: { category: 'ASSISTANT_PULSE_REVIEW' },
            route: 'chat',
            agentId,
            messageKind: 'pulse-review',
          });
          const target: SavedMessageNotificationTarget = {
            kind: wire.messageKind,
            agentId,
            conversationId: wire.conversationId,
            messageId: wire.messageId,
          };
          const chat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          const opened = await getChatConversationView(chat, wire.conversationId, {
            savedMessageTarget: target,
          });
          expect(opened?.notificationMessageId).toBe(wire.messageId);
          const saved = JSON.stringify(opened?.messages.find(({ id }) => id === wire.messageId));
          expect(saved).toContain(key);
          expect(saved).toContain('Review the two invitations in Calendar.');
          expect(saved).toContain('"pulseRatingAvailable":true');
          const ratings = store
            ? new FirestorePulseCardRatingRepository(store)
            : createPostgresPulseCardRatingRepository(db);
          const ratingTarget = { ...target, cardId: key };
          const vote = {
            operationId: randomUUID(),
            expectedRevision: 0,
            verdict: 'not_useful',
          } as const;
          expect(await pulseCardRating(chat, ratings, ratingTarget, vote)).toBeNull();
          expect(
            await ratings.rating(
              { ...ratingTarget, agentId: randomUUID() },
              {
                ...vote,
                reason: 'already_knew',
              },
            ),
          ).toBeNull();
          const savedVote = { ...vote, reason: 'already_knew' } as const;
          const result = await pulseCardRating(chat, ratings, ratingTarget, savedVote);
          expect(result).toMatchObject({
            receipt: { revision: 1, verdict: 'not_useful' },
            feedback: { operationId: vote.operationId, reason: savedVote.reason },
            conflict: false,
          });
          expect(await pulseCardRating(chat, ratings, ratingTarget)).toEqual(result);
          expect(await pulseCardRating(chat, ratings, ratingTarget, savedVote)).toEqual(result);
          const readDeliveries = store
            ? firestoreSavedPulseDeliveryClaims(store)
            : postgresSavedPulseDeliveryClaims(db);
          const conflictClaims = async () =>
            (await readDeliveries(agentId, new Date(+now + 1))).filter(
              ({ momentKey }) => momentKey === key,
            );
          const conflictClaim = { kind: 'conflict-proposal', momentKey: key, hasSavedNotice: true };
          const expectConflictCosts = async (saved: boolean) => {
            if (!store) return;
            const { claims } = await firestorePulseCostPublications(
              store,
              agentId,
              new Date(+now + 1),
            );
            expect(claims.filter(({ momentKey }) => momentKey === key)).toEqual(
              saved ? [conflictClaim] : [],
            );
          };
          expect(await conflictClaims()).toEqual([conflictClaim]);
          await expectConflictCosts(true);
          // A same-time copy in the very same owner's chat cannot replace the saved notice.
          const copyId = randomUUID();
          let originalParts: unknown;
          if (store) {
            const original = (await store.doc('messages', target.messageId).get()).data();
            if (!original) throw new Error('Missing conflict notice');
            originalParts = original.parts;
            await store
              .doc('messages', copyId)
              .create({ ...original, id: copyId, channelMessageId: null });
          } else {
            const [original] = await db
              .select()
              .from(messages)
              .where(eq(messages.id, target.messageId));
            if (!original) throw new Error('Missing conflict notice');
            originalParts = original.parts;
            await db.insert(messages).values({ ...original, id: copyId, channelMessageId: null });
          }
          expect(await conflictClaims()).toEqual([conflictClaim]);
          await expectConflictCosts(true);
          // Before voting shipped, the same original card was saved without a rating marker.
          if (!Array.isArray(originalParts)) throw new Error('Missing conflict parts');
          const replaceParts = async (parts: unknown[]) => {
            if (store) await store.doc('messages', target.messageId).update({ parts });
            else await db.update(messages).set({ parts }).where(eq(messages.id, target.messageId));
          };
          const legacyParts = structuredClone(originalParts);
          const conflict = legacyParts.find(
            (part) => part?.type === 'data-card' && part.data?.id === key,
          );
          expect(conflict.data.pulseRatingAvailable).toBe(true);
          delete conflict.data.pulseRatingAvailable;
          await replaceParts([...legacyParts, conflict]);
          expect(await conflictClaims()).toEqual([{ ...conflictClaim, hasSavedNotice: false }]);
          await expectConflictCosts(false);
          await replaceParts(legacyParts);
          expect(await pulseCardRating(chat, ratings, ratingTarget)).toBeNull();
          expect(await conflictClaims()).toEqual([conflictClaim]);
          await expectConflictCosts(true);
          expect(
            await chat.setMessageHidden(agentId, target.conversationId, target.messageId, true),
          ).toBe(true);
          expect(await conflictClaims()).toEqual([{ ...conflictClaim, hasSavedNotice: false }]);
          await expectConflictCosts(false);
          expect(await pulseCardRating(chat, ratings, ratingTarget)).toBeNull();
          expect(
            await chat.setMessageHidden(agentId, target.conversationId, target.messageId, false),
          ).toBe(true);
          expect(await conflictClaims()).toEqual([conflictClaim]);
          await expectConflictCosts(true);
          await replaceParts(originalParts);
          expect(await pulseCardRating(chat, ratings, ratingTarget)).toEqual(result);
          // Both clients omit the reason when switching back to Not useful.
          const positive = await pulseCardRating(chat, ratings, ratingTarget, {
            operationId: randomUUID(),
            expectedRevision: 1,
            verdict: 'useful',
          });
          expect(positive).toEqual({
            receipt: { revision: 2, verdict: 'useful' },
            feedback: result?.feedback,
            conflict: false,
          });
          const revisit = { ...vote, operationId: randomUUID(), expectedRevision: 2 };
          if (!result?.feedback) throw new Error('Missing saved Calendar feedback');
          const bindReason = async (cardId: string, savedAt: Date) => {
            if (store)
              await store.doc('pulseMailFeedback', target.messageId).update({ cardId, savedAt });
            else
              await db
                .update(pulseMailFeedback)
                .set({ cardId, savedAt })
                .where(eq(pulseMailFeedback.messageId, target.messageId));
          };
          await bindReason(`calendar-conflict:${'e'.repeat(64)}`, result.feedback.savedAt);
          try {
            expect(await pulseCardRating(chat, ratings, ratingTarget, revisit)).toBeNull();
            await bindReason(key, new Date(0));
            expect(await pulseCardRating(chat, ratings, ratingTarget, revisit)).toBeNull();
          } finally {
            await bindReason(key, result.feedback.savedAt);
          }
          expect(
            await chat.setMessageHidden(agentId, target.conversationId, target.messageId, true),
          ).toBe(true);
          try {
            expect(await pulseCardRating(chat, ratings, ratingTarget, revisit)).toBeNull();
          } finally {
            expect(
              await chat.setMessageHidden(agentId, target.conversationId, target.messageId, false),
            ).toBe(true);
          }
          expect(
            await pulseCardRating(chat, ratings, ratingTarget, {
              ...revisit,
              operationId: randomUUID(),
              reason: 'not_relevant',
            }),
          ).toEqual({ ...positive, conflict: true });
          expect(await pulseCardRating(chat, ratings, ratingTarget)).toEqual(positive);
          const revised = await pulseCardRating(chat, ratings, ratingTarget, revisit);
          expect(revised).toEqual({
            receipt: { revision: 3, verdict: 'not_useful' },
            feedback: result?.feedback,
            conflict: false,
          });
          const freshRatings = store
            ? new FirestorePulseCardRatingRepository(store)
            : createPostgresPulseCardRatingRepository(db);
          expect(await pulseCardRating(chat, freshRatings, ratingTarget)).toEqual(revised);
          expect(await pulseCardRating(chat, freshRatings, ratingTarget, revisit)).toEqual(revised);
          if (store) await store.doc('messages', copyId).delete();
          else await db.delete(messages).where(eq(messages.id, copyId));
          for (const privateDetail of [
            'Private appointment',
            'Fictional orientation',
            calendarId,
            'verified-conflict-0',
          ]) {
            expect(saved).not.toContain(privateDetail);
            expect(phonePayloads[0]).not.toContain(privateDetail);
          }
          expect(
            (
              await getChatConversationView(chat, wire.conversationId, {
                savedMessageTarget: { ...target, agentId: randomUUID() },
              })
            )?.notificationMessageId,
          ).not.toBe(wire.messageId);

          expect((await run('2030-04-03T15:20:00Z')).summary).toContain('min-gap');
          expect((await run('2030-04-03T16:00:00Z')).summary).toContain('already-said');
          pair = makePair('2030-04-03T20:00:00Z', 'other-conflict');
          await settings.updateDailyAlertCap(agentId, 1);
          expect((await run('2030-04-03T16:20:00Z')).summary).toContain('daily-cap');
          expect(await ledger()).toHaveLength(1);
          expect(phonePayloads).toHaveLength(1);
          await settings.updateDailyAlertCap(agentId, null);
          await settings.updateQuietHours(agentId, { quietStartMin: 300, quietEndMin: 720 });
          pair = makePair('2030-04-05T19:00:00Z', 'quiet-conflict');
          const quiet = await run('2030-04-05T14:40:00Z');
          expect(quiet.summary).toContain('conflict-proposal delivered');
          expect(quiet.summary).not.toContain('pinged');
          expect(await ledger()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'conflict-proposal',
                deliveredAt: now,
                pinged: false,
              }),
            ]),
          );
          expect(await settings.countHeldPings(agentId, new Date(+now - HOUR))).toMatchObject({
            quietHours: 1,
          });
          expect(phonePayloads).toHaveLength(1);
          pair = makePair('2030-04-07T14:40:01Z', 'expired-during-read');
          alterRecheck = async () => {
            setClock('2030-04-07T14:40:01Z');
            return pair;
          };
          const expired = await run('2030-04-07T14:40:00Z');
          expect(expired.summary).toContain('stale-source');
          expect(reads).toBe(2);
          expect(await ledger()).toHaveLength(2);
          expect(phonePayloads).toHaveLength(1);
          console.info(
            'D1_CONFLICT_INTERRUPT_READBACK',
            JSON.stringify({
              driver,
              key,
              target,
              deliveredTask: delivered.task.id,
              quietTask: quiet.task.id,
              pushes: phonePayloads.length,
            }),
          );
        } finally {
          vi.useRealTimers();
          vi.unstubAllEnvs();
          resetConfigForTest();
          if (store) await disposeStore(store);
          await isolated?.close();
        }
      },
    );

    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens a 14-day promise and its independent six-hour interrupt on ${driver}`,
      async () => {
        let now = new Date(START);
        const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
        const db = isolated?.db ?? (undefined as unknown as Db);
        const store = driver === 'firestore' ? emulatorStore(() => now) : null;
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          const setClock = (timestamp: number) => {
            now = new Date(timestamp);
            vi.setSystemTime(now);
          };
          setClock(START);
          const agentId = store ? randomUUID() : await assertPostgresInstallationOwner(db);
          if (store)
            await store.doc('agents', agentId).set({
              id: agentId,
              name: 'Fixture Owner',
              email: 'owner@example.test',
              timezone: 'UTC',
              workspacePrefix: 'd1-test',
            });
          else {
            await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, agentId));
            await db.delete(schedules).where(eq(schedules.agentId, agentId));
          }

          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, SPACE)
            : createPostgresExecutionPersistence(db);
          const scheduler = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const conversation = {
            id: randomUUID(),
            agentId,
            channel: 'chat',
            trust: 'owner',
            isPrimary: true,
          };
          if (store) await store.doc('conversations', conversation.id).set(conversation);
          else await db.insert(conversations).values(conversation);
          const seed = async (title: string, dueAt: Date, confidence = '0.9') => {
            const source = {
              id: randomUUID(),
              conversationId: conversation.id,
              role: 'user',
              origin: 'owner',
              text: `I will ${title}.`,
              parts: [],
              createdAt: now,
            };
            const row = {
              id: randomUUID(),
              agentId,
              conversationId: conversation.id,
              sourceMessageId: source.id,
              sourceOccurrenceKey: `v1:${agentId}:${conversation.id}:promise:${source.id}`,
              kind: 'promise',
              title,
              nextAction: title,
              details: '',
              status: 'open',
              dueAt,
              confidence,
              contentHash: randomUUID(),
              createdAt: now,
              updatedAt: now,
            };
            if (store) {
              await store.doc('messages', source.id).set(encodeRecord(source));
              await store.doc('commitments', row.id).set(encodeRecord(row));
            } else {
              await db.insert(messages).values(source);
              await db.insert(commitments).values(row);
            }
            return row;
          };
          const due = new Date(START + 14 * 24 * HOUR);
          const promise = await seed('Renew the fictional library card', due);
          const outside = await seed('Sort the fictional archive', new Date(+due + 1));
          const digestId = momentReceiptId(agentId, commitmentDigestMomentKey(promise.id, due));
          const message = async (id: string) =>
            store
              ? decodeRecord<Records['messages']>((await store.doc('messages', id).get()).data())
              : (await db.select().from(messages).where(eq(messages.id, id)))[0];
          const digestReceipt = async () =>
            store
              ? decodeRecord<Records['commitmentDigestMentions']>(
                  (await store.doc('commitmentDigestMentions', digestId).get()).data(),
                )
              : (
                  await db
                    .select()
                    .from(commitmentDigestMentions)
                    .where(eq(commitmentDigestMentions.id, digestId))
                )[0];
          const scheduledTask = async (name: string) => {
            const run = (await runScheduleBatch(scheduler, 'UTC', { now })).find(
              (result) => result.schedule === name,
            );
            if (!run) throw new Error(`No scheduled task for ${name}`);
            const task = await persistence.tasks.getTask(run.taskId);
            if (!task) throw new Error('Scheduled task did not reopen');
            return task;
          };

          await scheduler.ensure({
            agentId,
            name: DAILY_BRIEFING,
            nextRunAt: now,
            cron: '0 12 * * *',
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          });
          const model = vi.fn(() => {
            throw new Error('Unexpected model call');
          });
          const router = { object: model } as unknown as Parameters<
            typeof runBriefing
          >[0]['router'];
          const briefing = (
            task: Awaited<ReturnType<typeof scheduledTask>>,
            activeRouter = router,
          ) =>
            runBriefing(
              { db, persistence, router: activeRouter },
              { agentId, now, taskId: task.id, trigger: task.trigger },
            );
          const first = await scheduledTask(DAILY_BRIEFING);
          const outcome = (await briefing(first)).outcome;
          const digest = await digestReceipt();
          if (!digest) throw new Error('No saved 14-day receipt');
          expect(outcome).toEqual({ kind: 'delivered', messageId: digest.messageId });
          const saved = JSON.stringify((await message(digest.messageId))?.parts);
          expect(saved).toContain(promise.title);
          expect(saved).not.toContain(outside.title);
          expect((await briefing(first)).outcome).toEqual(outcome);

          if (store) await store.doc('commitments', outside.id).update({ status: 'resolved' });
          else
            await db
              .update(commitments)
              .set({ status: 'resolved' })
              .where(eq(commitments.id, outside.id));
          setClock(START + 24 * HOUR);
          expect((await briefing(await scheduledTask(DAILY_BRIEFING))).outcome).toEqual({
            kind: 'quiet',
          });
          expect(await digestReceipt()).toEqual(digest);

          setClock(+due - 6 * HOUR - 20 * 60_000);
          await scheduler.ensure({
            agentId,
            name: 'pulse',
            nextRunAt: now,
            cron: '*/20 * * * *',
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const pulse = async () => {
            const task = await scheduledTask('pulse');
            return {
              task,
              result: await runPulse({ db, persistence }, { agentId, now, taskId: task.id }),
            };
          };
          expect((await pulse()).result.delivered).toBeNull();
          setClock(+due - 6 * HOUR);
          const interrupt = await pulse();
          expect(interrupt.result.delivered).toBe('commitment-due');
          const key = commitmentDueMomentKey(promise.id, due);
          const ledgers = store
            ? (await store.collection('proactiveMoments').where('momentKey', '==', key).get()).docs
            : await db.select().from(proactiveMoments).where(eq(proactiveMoments.momentKey, key));
          expect(ledgers).toHaveLength(1);
          const savedInterrupt = store
            ? (
                await store.collection('messages').where('taskId', '==', interrupt.task.id).get()
              ).docs.map((doc) => decodeRecord<Records['messages']>(doc.data()))
            : await db.select().from(messages).where(eq(messages.taskId, interrupt.task.id));
          expect(savedInterrupt).toHaveLength(1);
          expect(savedInterrupt[0]?.id).not.toBe(digest.messageId);
          expect(JSON.stringify(savedInterrupt[0]?.parts)).toContain(key);
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
          resetConfigForTest();
          setClock(+due + 13 * HOUR);
          const lead = (id: string, minutes: number, location?: string) => ({
            eventId: id,
            calendarId: 'fixture-calendar',
            calendar: 'Fixture',
            calendarPurpose: 'commitments' as const,
            organizer: 'facilitator@studio.example.test',
            status: 'confirmed',
            summary: id,
            start: new Date(+now + minutes * 60_000).toISOString(),
            end: new Date(+now + (minutes + 190) * 60_000).toISOString(),
            blocksTime: true,
            allDay: false,
            location,
          });
          const calendarReader = vi.fn<NonNullable<PulseDeps['calendarReader']>>(
            async ({ timeMin, timeMax }) => {
              expect(+timeMax - +timeMin).toBe(6 * HOUR);
              return {
                complete: true,
                events: [
                  lead('Fictional remote workshop', 4, 'https://meeting.example.test'),
                  lead('Fictional museum visit', 30, 'Example Museum'),
                ],
              };
            },
          );
          const audit = vi.fn(async (_attempt: PulseAuditReadback) => undefined);
          const leadTask = await scheduledTask('pulse');
          expect(
            (
              await runPulse(
                { db, persistence, calendarReader, weeklyAuditObserver: audit },
                { agentId, now, taskId: leadTask.id },
              )
            ).delivered,
          ).toBe('event-lead');
          expect(calendarReader).toHaveBeenCalledOnce();
          const selectedMessage = audit.mock.calls[0]?.[0].delivery?.messageId;
          if (!selectedMessage) throw new Error('The Pulse event receipt did not reopen');
          expect((await message(selectedMessage))?.text).toContain('Fictional museum visit');
          // A separately scheduled review shares the durable occurrence and pacing fences.
          // A missing Calendar reader and a failed mail source cannot manufacture a finding.
          setClock(+now + 24 * HOUR);
          const awareness = PROACTIVE_AWARENESS_SCHEDULE;
          await scheduler.ensure({
            agentId,
            name: awareness.name,
            cron: awareness.cron,
            nextRunAt: now,
            taskTemplate: awareness.taskTemplate,
          });
          const reviewTask = await scheduledTask(awareness.name);
          const job = codeJobName(reviewTask);
          expect(job).toBe('life-awareness.review');
          if (!job) throw new Error('Managed awareness did not select its typed reader');
          const run = (task = reviewTask) => runCodeJob({ db, persistence, router }, job, task);
          expect((await run()).summary).toMatch(
            /no qualifying observation.*Calendar unavailable; mail unavailable/,
          );
          const dueForReview = new Date(+now + 5 * HOUR);
          const source = await seed('Return the fictional library map', dueForReview);
          const review = await run();
          expect(review.summary).toContain('commitment-due');
          const notice = store
            ? (
                await store.collection('messages').where('taskId', '==', reviewTask.id).get()
              ).docs.map((row) => decodeRecord<Records['messages']>(row.data()))
            : await db.select().from(messages).where(eq(messages.taskId, reviewTask.id));
          expect(notice).toHaveLength(1);
          expect(JSON.stringify(notice[0]?.parts)).toContain(
            commitmentDueMomentKey(source.id, dueForReview),
          );
          setClock(+now + 2 * HOUR);
          expect((await run()).summary).toContain('no qualifying observation');
          const secondRead = store
            ? (
                await store.collection('messages').where('taskId', '==', reviewTask.id).get()
              ).docs.map((row) => row.get('id'))
            : (
                await db
                  .select({ id: messages.id })
                  .from(messages)
                  .where(eq(messages.taskId, reviewTask.id))
              ).map((row) => row.id);
          expect(secondRead).toEqual([notice[0]?.id]);
          expect((await runPulse({ db, persistence }, { agentId, now })).delivered).toBeNull();
          setClock(+now + 24 * HOUR);
          const nearer = await seed(
            'Check a tentative fictional delivery',
            new Date(+now + HOUR),
            '0.2',
          );
          const verified = await seed(
            'Return a confirmed fictional delivery',
            new Date(+now + 2 * HOUR),
            '0.9',
          );
          const settings = store
            ? new FirestoreSettingsRepository(store, agentId)
            : createPostgresSettingsRepository(db);
          await settings.patchPulseKindPreferences(agentId, { 'commitment-due': false });
          const muted = await pulse();
          expect(muted.result).toMatchObject({ delivered: null, heldBy: 'kind-disabled' });
          const noticesFor = async (taskId: string) =>
            store
              ? (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
                  (doc) => decodeRecord<Records['messages']>(doc.data()),
                )
              : db.select().from(messages).where(eq(messages.taskId, taskId));
          expect(await noticesFor(muted.task.id)).toEqual([]);
          await settings.patchPulseKindPreferences(agentId, { 'commitment-due': true });
          setClock(+now + 20 * 60_000);
          const ranked = await pulse();
          expect(ranked.result.delivered).toBe('commitment-due');
          const [savedRanked] = await noticesFor(ranked.task.id);
          const rankedKey = commitmentDueMomentKey(verified.id, verified.dueAt);
          const nearerKey = commitmentDueMomentKey(nearer.id, nearer.dueAt);
          expect(JSON.stringify(savedRanked?.parts)).toContain(rankedKey);
          expect(JSON.stringify(savedRanked?.parts)).not.toContain(nearerKey);
          const rankedLedger = async () =>
            store
              ? (
                  await store
                    .collection('proactiveMoments')
                    .where('momentKey', '==', rankedKey)
                    .get()
                ).docs
              : db.select().from(proactiveMoments).where(eq(proactiveMoments.momentKey, rankedKey));
          expect(await rankedLedger()).toHaveLength(1);
          expect(
            (await runPulse({ db, persistence }, { agentId, now, taskId: ranked.task.id }))
              .delivered,
          ).toBeNull();
          expect((await noticesFor(ranked.task.id)).map(({ id }) => id)).toEqual([savedRanked?.id]);
          expect(await rankedLedger()).toHaveLength(1);

          const subjectAttribution = {
            state: 'attributed',
            people: [{ id: 'fixture-person', label: 'Family member' }],
            basis: ['attendee'],
          };
          for (const scenario of ['partial', 'moved', 'unavailable', 'confirmed'] as const) {
            setClock(+now + 24 * HOUR);
            let calls = 0;
            const reader: NonNullable<PulseDeps['calendarReader']> = async (window) => {
              calls++;
              expect(window).toEqual({ timeMin: now, timeMax: new Date(+now + 6 * HOUR), agentId });
              if (calls === 2 && scenario === 'unavailable')
                throw new Error('Synthetic Calendar confirmation unavailable');
              const appointmentStart = calls === 2 && scenario === 'moved' ? 240 : 14;
              return {
                complete: scenario !== 'partial',
                events: [
                  lead('Fictional work review', 8),
                  { ...lead('Fictional library pickup', 12), subjectAttribution },
                  { ...lead('Fictional family appointment', appointmentStart), subjectAttribution },
                ].map((event) => ({ ...event, eventId: `${event.eventId}-${scenario}` })),
              };
            };

            const calendarTask = await scheduledTask('pulse');
            const runCalendar = () =>
              runPulse(
                { db, persistence, calendarReader: reader },
                { agentId, now, taskId: calendarTask.id },
              );
            expect((await runCalendar()).delivered).toBe('event-lead');
            const [savedLead] = await noticesFor(calendarTask.id);
            expect(savedLead?.text).toContain(
              scenario === 'confirmed' ? 'Fictional library pickup' : 'Fictional work review',
            );
            expect(savedLead?.text?.includes('same household member')).toBe(
              scenario === 'confirmed',
            );
            expect(calls).toBe(scenario === 'partial' ? 1 : 2);
            expect((await runCalendar()).delivered).toBeNull();
            const actualLead = await noticesFor(calendarTask.id);
            expect(actualLead.map(({ id }) => id)).toEqual([savedLead?.id]);
          }
          setClock(+now + 24 * HOUR);
          const calendarStore = persistence.pulse ?? postgresPulseRepository(db);
          await settings.patchPulseKindPreferences(agentId, { 'event-lead': false });
          const earlierOld = lead('Fictional rescheduled checkout', 5);
          const laterOld = lead('Fictional afternoon revision', 240);
          const moved = [lead(earlierOld.eventId, 300), lead(laterOld.eventId, 120)];
          await calendarStore.syncCalendarSnapshot(agentId, {
            cancelled: [],
            seen: [earlierOld, laterOld].flatMap((event) => {
              const snapshot = toSnapshotRow(event);
              return snapshot ? [snapshot] : [];
            }),
            staleBefore: now,
            now,
          });
          const readMoves: NonNullable<PulseDeps['calendarReader']> = async ({ timeMin }) => ({
            complete: true,
            events: moved.filter(({ start }) => Date.parse(start) >= +timeMin),
          });
          const runMoves = async () => {
            const task = await scheduledTask('pulse');
            return {
              task,
              result: await runPulse(
                { db, persistence, calendarReader: readMoves },
                { agentId, now, taskId: task.id },
              ),
            };
          };
          const firstMove = await runMoves();
          expect(firstMove.result.delivered).toBe('calendar-moved');
          const firstKey = `calendar-moved:fixture-calendar:${earlierOld.eventId}:${moved[0]?.start}`;
          const secondKey = `calendar-moved:fixture-calendar:${laterOld.eventId}:${moved[1]?.start}`;
          const [savedMove] = await noticesFor(firstMove.task.id);
          expect(JSON.stringify(savedMove?.parts)).toContain(firstKey);
          expect(await calendarStore.momentKeys(agentId, 'calendar-moved')).toEqual([firstKey]);
          setClock(+now + 65 * 60_000);
          const secondMove = await runMoves();
          expect(secondMove.result.delivered).toBe('calendar-moved');
          expect(JSON.stringify((await noticesFor(secondMove.task.id))[0]?.parts)).toContain(
            secondKey,
          );
          setClock(+now + 65 * 60_000);
          const replay = await runMoves();
          expect(replay.result.delivered).toBeNull();
          expect(await noticesFor(replay.task.id)).toEqual([]);
          expect((await calendarStore.momentKeys(agentId, 'calendar-moved')).sort()).toEqual(
            [firstKey, secondKey].sort(),
          );

          expect(
            codeJobName({
              ...reviewTask,
              trigger: {
                source: 'schedule',
                payload: {
                  scheduleId: awarenessTaskSchedule(reviewTask),
                  schedule: awareness.name,
                  instruction: 'An owner-customized review',
                },
              },
            }),
          ).toBeNull();
          // Under the seven-card cap, validated confidence changes the saved winner.
          for (const row of [promise, source, nearer, verified]) {
            if (store) await store.doc('commitments', row.id).update({ status: 'resolved' });
            else
              await db
                .update(commitments)
                .set({ status: 'resolved' })
                .where(eq(commitments.id, row.id));
          }
          const nextMorning = new Date(+now + 24 * HOUR);
          nextMorning.setUTCHours(12, 0, 0, 0);
          setClock(+nextMorning);
          const nearerPromises = [];
          for (let index = 0; index < 7; index++) {
            nearerPromises.push(
              await seed(
                `Return the fictional volume ${index}`,
                new Date(+now + HOUR + index * 60_000),
                '0.6',
              ),
            );
          }
          const stronger = await seed(
            'Return the verified fictional volume',
            new Date(+now + 2 * HOUR),
          );
          const zero = await seed('Zero confidence fictional volume', new Date(+now + 60_000), '0');
          // PostgreSQL rejects this value at write time. Firestore can carry it into the scorer.
          const unbounded = store
            ? await seed('Out-of-range fictional volume', new Date(+now + 60_000), '1.5')
            : null;
          const rankedMorning = await scheduledTask(DAILY_BRIEFING);
          const draftFallback = {
            object: vi.fn(async () => ({ ok: false })),
          } as unknown as typeof router;
          const runRankedMorning = () => briefing(rankedMorning, draftFallback);
          const selectedMorning = (await runRankedMorning()).outcome;
          if (selectedMorning?.kind !== 'delivered')
            throw new Error('Missing saved ranked Morning Stack');
          const rankedMessage = await message(selectedMorning.messageId);
          const keyFor = (row: typeof stronger) => `morning-commitment:${row.id}:${+row.dueAt}`;
          const savedKeys = savedMorningStackParts(
            rankedMessage?.parts,
            rankedMorning.id,
          )?.cards.map(({ id }) => id);
          expect(savedKeys).toEqual([stronger, ...nearerPromises.slice(0, 6)].map(keyFor));
          expect(savedKeys).not.toContain(keyFor(zero));
          if (unbounded) expect(savedKeys).not.toContain(keyFor(unbounded));
          expect((await runRankedMorning()).outcome).toEqual(selectedMorning);
          expect((await noticesFor(rankedMorning.id)).map(({ id }) => id)).toEqual([
            selectedMorning.messageId,
          ]);

          expect(model).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
          resetConfigForTest();
          vi.useRealTimers();
          if (store) await disposeStore(store);
          await isolated?.close();
        }
      },
      120_000,
    );
  }
});
