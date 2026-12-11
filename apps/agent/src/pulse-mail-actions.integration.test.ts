import { randomUUID } from 'node:crypto';
import { pulseMailCard, pulseMailFeedback } from '@assistant/application/chat';
import {
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresPulseMailFeedbackRepository,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  FirestoreApplicationChatPersistence,
  FirestoreEmailSyncRepository,
  FirestorePulseMailFeedbackRepository,
  FirestorePulseRepository,
} from '@assistant/firestore';
import type {
  ApplicationChatPersistence,
  EmailSyncRepository,
  PulseMailFeedbackRepository,
  PulseRepository,
} from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import {
  mailMoment,
  persistNextPulseMoment,
  postgresPulseRepository,
} from '../../../packages/core/src/proactive/pulse.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';

const now = new Date('2037-05-01T12:00:00.000Z');
const day = 86_400_000;

type Fixture = {
  chat: ApplicationChatPersistence;
  email: EmailSyncRepository;
  pulse: PulseRepository;
  feedback: PulseMailFeedbackRepository;
  agentId: string;
  dispose: () => Promise<void>;
};

async function fixture(driver: 'postgres' | 'firestore'): Promise<Fixture> {
  if (driver === 'firestore') {
    const store = emulatorStore(() => now);
    const agentId = randomUUID();
    await store.doc('agents', agentId).set(
      encodeRecord({
        id: agentId,
        name: 'Synthetic owner',
        email: 'owner@example.test',
        timezone: 'UTC',
      }),
    );
    return {
      agentId,
      chat: new FirestoreApplicationChatPersistence(store, agentId),
      email: new FirestoreEmailSyncRepository(store, agentId),
      pulse: new FirestorePulseRepository(store),
      feedback: new FirestorePulseMailFeedbackRepository(store),
      dispose: () => disposeStore(store),
    };
  }

  assertAllocatedTestTarget({
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
    kind: 'standard',
  });
  const db = createDb(process.env.TEST_DATABASE_URL!);
  const chat = createPostgresApplicationChatPersistence(db);
  const { id: agentId } = await chat.resolveAgent();
  return {
    agentId,
    chat,
    email: createPostgresEmailSyncRepository(db, agentId),
    pulse: postgresPulseRepository(db),
    feedback: createPostgresPulseMailFeedbackRepository(db),
    // The test runner destroys its isolated database after the run.
    dispose: async () => {
      await db.$client.end();
    },
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  // This replay races two pairs of writes against the same Firestore documents.
  const options = driver === 'firestore' ? { timeout: 20_000 } : {};
  describe.skipIf(
    driver === 'firestore' &&
      !/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
  )(`${driver} delivered Pulse mail controls`, options, () => {
    it('reads and reconciles obligation decisions on the original saved card', async () => {
      const { agentId, chat, email, pulse, feedback, dispose } = await fixture(driver);
      try {
        const conversation = await chat.getOrCreatePrimaryConversation(agentId);
        const threadId = randomUUID();
        const seedMail = async (receivedAt: Date) => {
          const providerMessageId = randomUUID();
          const row = {
            agentId,
            conversationId: conversation.id,
            channelMessageId: `gmail:${providerMessageId}`,
            mailbox: 'owner@example.test',
            providerMessageId,
            providerThreadId: threadId,
            providerReceivedAt: receivedAt,
            fromEmail: 'sender@example.test',
            fromName: 'Synthetic sender',
            subject: 'Synthetic deliverable',
            contentTrust: 'known',
            authenticated: true,
            category: 'personal',
            importance: 5,
            actionable: true,
            reason: 'Synthetic fixture',
            dates: [],
            pipelineStage: 'complete',
            scoreStatus: 'prepared',
            cardCandidate: false,
            messagePersisted: true,
          } as const;
          await email.recordIngest(row);
          return row;
        };
        const source = await seedMail(new Date(now.getTime() - day));
        const moment = mailMoment(source, 'UTC', now);
        const result = await persistNextPulseMoment(pulse, {
          agentId,
          timeZone: 'UTC',
          now,
          observationFence: null,
          dailyCap: 5,
          candidates: [
            {
              ...moment,
              emailSource: {
                channelMessageId: source.channelMessageId,
                threadId,
                providerMessageId: source.providerMessageId,
                obligationVersion: 0,
              },
            },
          ],
        });
        const delivery = result.notice;
        expect(delivery?.status).toBe('persisted');
        if (!delivery) throw new Error('Synthetic card was not delivered');
        const { conversationId, messageId } = delivery;
        const [saved] = (await chat.listMessagesByIds(agentId, conversationId, [messageId])) ?? [];
        expect(saved?.parts).toContainEqual(
          expect.objectContaining({
            type: 'data-card',
            data: expect.objectContaining({
              id: moment.key,
              pulseMailSource: source.channelMessageId,
            }),
          }),
        );
        const scope = [chat, email, conversationId, messageId] as const;
        expect(await pulseMailCard(...scope, undefined, now)).toMatchObject({
          state: { status: 'open', version: 0 },
        });

        const snooze = { decision: 'snooze', expectedVersion: 0 } as const;
        const lostResponse = {
          getEmailObligation: email.getEmailObligation.bind(email),
          resolvePulseMailObligation: email.resolvePulseMailObligation.bind(email),
          async decideEmailObligation(
            input: Parameters<EmailSyncRepository['decideEmailObligation']>[0],
          ) {
            await email.decideEmailObligation(input);
            throw new Error('Synthetic lost write response');
          },
        };
        const snoozed = await pulseMailCard(
          chat,
          lostResponse,
          conversationId,
          messageId,
          snooze,
          now,
        );
        expect(snoozed).toEqual({
          confirmed: true,
          state: {
            status: 'snoozed',
            version: 1,
            lastDecision: 'snooze',
            snoozedUntil: new Date(now.getTime() + day).toISOString(),
          },
        });
        expect(await pulseMailCard(...scope, snooze, now)).toEqual(snoozed);
        expect(
          await pulseMailCard(...scope, { decision: 'resolve', expectedVersion: 0 }, now),
        ).toEqual({ ...snoozed, confirmed: false });
        const feedbackScope = [chat, feedback, conversationId, messageId] as const;
        const obligationBefore = await email.ingestRecord(source.channelMessageId);
        const messageBefore = (
          await chat.listMessagesByIds(agentId, conversationId, [messageId])
        )?.[0];
        expect(await pulseMailFeedback(...feedbackScope)).toEqual({ feedback: null });
        const choice = { reason: 'already_knew', operationId: randomUUID() } as const;
        const results = await Promise.all([
          pulseMailFeedback(...feedbackScope, choice),
          pulseMailFeedback(...feedbackScope, choice),
        ]);
        expect(results[0]).toMatchObject({ feedback: choice });
        expect(results[1]).toEqual(results[0]);
        expect(
          await pulseMailFeedback(...feedbackScope, {
            reason: 'not_relevant',
            operationId: randomUUID(),
          }),
        ).toEqual(results[0]);
        expect(await pulseMailFeedback(...feedbackScope)).toEqual(results[0]);
        expect(
          await feedback.feedback({ agentId: randomUUID(), conversationId, messageId }),
        ).toBeNull();
        expect(
          await feedback.feedback({ agentId: randomUUID(), conversationId, messageId }, choice),
        ).toBeNull();
        expect(await pulseMailFeedback(chat, feedback, randomUUID(), messageId, choice)).toBeNull();
        expect(await email.ingestRecord(source.channelMessageId)).toEqual(obligationBefore);
        expect(await pulseMailCard(...scope, undefined, now)).toEqual({
          ...snoozed,
          confirmed: false,
        });
        expect((await chat.listMessagesByIds(agentId, conversationId, [messageId]))?.[0]).toEqual(
          messageBefore,
        );
        const afterWake = new Date(now.getTime() + day);
        expect(await pulseMailCard(...scope, undefined, afterWake)).toMatchObject({
          state: { status: 'open', version: 1 },
        });
        const done = { decision: 'resolve', expectedVersion: 1 } as const;
        const concurrent = await Promise.all([
          pulseMailCard(...scope, done, afterWake),
          pulseMailCard(...scope, done, afterWake),
        ]);
        for (const item of concurrent)
          expect(item).toMatchObject({ confirmed: true, state: { status: 'done', version: 2 } });
        const reopened = await pulseMailCard(
          ...scope,
          { decision: 'reopen', expectedVersion: 2 },
          afterWake,
        );
        expect(reopened).toMatchObject({ confirmed: true, state: { status: 'open', version: 3 } });

        const foreignChat = {
          ...chat,
          resolveAgent: async () => ({ ...(await chat.resolveAgent()), id: randomUUID() }),
          listMessagesByIds: chat.listMessagesByIds.bind(chat),
        };
        expect(
          await pulseMailCard(
            foreignChat,
            email,
            conversationId,
            messageId,
            { decision: 'resolve', expectedVersion: 3 },
            afterWake,
          ),
        ).toBeNull();
        expect(await pulseMailCard(...scope, undefined, afterWake)).toEqual({
          ...reopened,
          confirmed: false,
        });
        const latest = await seedMail(now);
        expect(
          await pulseMailCard(...scope, { decision: 'resolve', expectedVersion: 3 }, afterWake),
        ).toEqual({ state: null, confirmed: false });
        expect(await pulseMailFeedback(...feedbackScope)).toEqual(results[0]);
        expect(await email.getEmailObligation(agentId, latest.channelMessageId)).toMatchObject({
          obligationVersion: 0,
        });
      } finally {
        await dispose();
      }
    });
  });
}
