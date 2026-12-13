import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getChatConversationView, pulseMailCard } from '@assistant/application/chat';
import { decideOwnerEmailObligation } from '@assistant/application/email-obligations';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreEmailSyncRepository,
  FirestoreNotificationOutboxRepository,
} from '@assistant/firestore';
import type { EmailSyncRepository, PulseMailResolutionTarget } from '@assistant/persistence';
import { PULSE_MAIL_RESOLUTION_PART, type Records } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import {
  type PulseMoment,
  persistNextPulseMoment,
  postgresPulseRepository,
  runPulse,
} from '../../packages/core/src/proactive/pulse.js';
import { readRatingPreferences } from '../../packages/core/src/proactive/rating-preferences.js';
import { decodeRecord, encodeRecord } from '../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../packages/modules/src/push/channel.js';
import { replayAmbientSleepAdmission } from '../agent/src/capture-push.fixture.js';
import { createPulseMailPostgresFixture } from '../agent/src/pulse-mail-postgres.fixture.js';

import {
  POST as decideSecurityCard,
  GET as readSecurityCard,
} from './app/api/mobile/v1/chat/security-card/route.js';
import { GET as readChat } from './app/api/mobile/v1/chats/[id]/route.js';
import {
  POST as decideObligation,
  GET as readObligations,
} from './app/api/mobile/v1/email-obligations/route.js';

const wiring = vi.hoisted(() => ({
  email: vi.fn(),
  owner: vi.fn(),
  chat: vi.fn(),
  saved: vi.fn(),
  bearer: 'e8-fictional-test-bearer',
}));
vi.mock('@/auth', () => ({ isAuthed: async () => false }));
vi.mock('@/lib/mobile-access-token', () => ({ getMobileAccessToken: async () => wiring.bearer }));
vi.mock('@/lib/server', () => ({
  getEmailObligationRepository: wiring.email,
  getChatApplication: () => ({ getChatConversation: wiring.chat }),
  savedOwnerAssistantMessageParts: wiring.saved,
  getDb: () => null,
}));
// Bearer checks stay real. Owner lookup has its own tests in mobile-auth.test.ts, so each
// leg names its fixture owner here and can swap in a foreign one.
vi.mock('@/mobile-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mobile-auth')>()),
  resolveAuthenticatedInstallationOwner: async () => ({
    ok: true as const,
    ownerId: (await wiring.owner()) as string,
  }),
}));

const authorization = { authorization: `Bearer ${wiring.bearer}` };
const obligationURL = 'http://localhost/api/mobile/v1/email-obligations';

function decide(body: Record<string, unknown>, headers = authorization) {
  return decideObligation(
    new Request(obligationURL, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

async function obligationReadback() {
  const response = await readObligations(new Request(obligationURL, { headers: authorization }));
  expect(response.status).toBe(200);
  return (await response.json()).obligations;
}

type ApnsClient = Parameters<typeof notifyOwnerByPush>[0]['apns'];
type PulseDatabase = Parameters<typeof runPulse>[0]['db'];

const SPACE = { provider: 'synthetic', model: 'mail-fixture', dimensions: 1536, revision: '1' };
const now = new Date('2026-12-03T18:00:00Z');
const received = new Date('2026-12-03T14:00:00Z');
const title = 'Confirm the fictional library room booking';

function fixtureMailId(channelMessageId: string) {
  const hex = createHash('sha256')
    .update(JSON.stringify(['email-ingest', channelMessageId]))
    .digest('hex');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each(['resolve', 'snooze', 'security'] as const)(
    `publishes and replays the exact %s card decision on ${driver}`,
    { timeout: 60_000 },
    async (action) => {
      const security = action === 'security';
      const postgres = driver === 'postgres' ? await createPulseMailPostgresFixture() : undefined;
      const firestore = driver === 'firestore' ? emulatorStore() : undefined;
      try {
        const agentId = postgres?.agentId ?? randomUUID();
        const channelMessageId = `gmail:e8-${randomUUID()}`;
        const providerMessageId = channelMessageId;
        const providerThreadId = `thread:${channelMessageId}`;
        const id = fixtureMailId(channelMessageId);
        const row = {
          id,
          agentId,
          mailbox: 'owner@example.test',
          channelMessageId,
          providerThreadId,
          providerMessageId,
          providerReceivedAt: received,
          fromEmail: 'bookings@fictional-library.example',
          fromName: 'Fictional library',
          subject: security ? 'Sign-in from a fictional laptop' : title,
          category: security ? 'security' : 'personal',
          contentTrust: 'unknown',
          authenticated: true,
          actionable: true,
          pipelineStage: 'complete',
          importance: 5,
          createdAt: received,
          updatedAt: received,
          obligationStatus: 'unknown',
          obligationVersion: 0,
        } as const;
        const setSource = async (patch: Partial<Records['emailIngest']>) => {
          if (postgres) await postgres.setSource(id, patch);
          else await firestore?.doc('emailIngest', id).update(encodeRecord(patch));
        };
        if (postgres) {
          await postgres.seedSource(row);
        } else if (firestore) {
          await firestore.doc('agents', agentId).set(
            encodeRecord({
              id: agentId,
              name: 'Fictional owner',
              email: 'owner@example.test',
              timezone: 'UTC',
              createdAt: received,
              updatedAt: received,
            }),
          );
          await firestore.doc('emailIngest', id).set(encodeRecord(row));
        } else throw new Error('Missing store');
        const email = postgres
          ? postgres.email
          : new FirestoreEmailSyncRepository(firestore!, agentId);
        const outbox = postgres
          ? postgres.outbox
          : new FirestoreNotificationOutboxRepository(firestore!, agentId);
        const firestorePersistence =
          firestore && createFirestoreExecutionPersistence(firestore, agentId, SPACE);
        const chat = postgres
          ? postgres.db
          : new FirestoreApplicationChatPersistence(firestore!, agentId);
        wiring.email.mockImplementation((owner?: string): EmailSyncRepository => {
          if (owner && owner !== agentId) throw new Error('Wrong installation owner');
          return email;
        });
        wiring.owner.mockResolvedValue(agentId);
        wiring.chat.mockImplementation((conversationId, input) =>
          getChatConversationView(chat, conversationId, input),
        );
        const persistedChat =
          postgres?.chat ?? new FirestoreApplicationChatPersistence(firestore!, agentId);
        wiring.saved.mockImplementation(
          async (ownerId: string, conversationId: string, messageId: string) => {
            const [saved] =
              (await persistedChat.listMessagesByIds(ownerId, conversationId, [messageId])) ?? [];
            return saved?.role === 'assistant' &&
              saved.origin === 'assistant' &&
              saved.hiddenAt == null
              ? saved.parts
              : [];
          },
        );
        const observeSecurity = (source: string, device: string) => {
          const evidence = {
            providerIncidentRef: 'FIXTURE-SECURITY-177',
            eventType: 'sign-in',
            affectedAccount: 'owner@example.test',
            eventAt: received.toISOString(),
            device,
            evidenceQuote: `Sign-in reference FIXTURE-SECURITY-177 for owner@example.test from ${device} at ${received.toISOString()}.`,
          };
          return email.observeSecurityIncident({
            agentId,
            channelMessageId: source,
            sourceMessageId: '<notice@fictional-library.example>',
            mailbox: row.mailbox,
            authenticated: true,
            evidence,
            sourceText: evidence.evidenceQuote,
            observedAt: received,
            observationFence: null,
          });
        };
        const securityNotice = security
          ? await observeSecurity(channelMessageId, 'Fixture laptop')
          : null;
        if (!security) {
          expect(
            await decideOwnerEmailObligation(email, {
              channelMessageId,
              decision: 'confirm_open',
              expectedVersion: 0,
              now: received,
            }),
          ).toBe(true);
        }
        const send = vi
          .fn<ApnsClient['send']>()
          .mockResolvedValue({ ok: true, apnsId: 'fictional-apns' });
        const pushed = await runPulse(
          {
            db: postgres?.db ?? ({} as PulseDatabase),
            ...(firestorePersistence ? { persistence: firestorePersistence } : {}),
            emailThreadReader: async ({ threadId }) => ({
              threadId,
              latestMessageId: providerMessageId,
              latestReceivedAt: received,
            }),
            notifyOwner: (notice) =>
              notifyOwnerByPush(
                {
                  owner: async () => ({ id: agentId, name: 'Fictional owner' }),
                  notificationOutbox: outbox,
                  admitAmbientSleepWindow: replayAmbientSleepAdmission(
                    postgres?.nudgePolicy ?? firestorePersistence?.nudgePolicy,
                    { id: agentId, timezone: 'UTC' },
                    () => now,
                  ),
                  apns: { configured: () => true, send } as unknown as ApnsClient,
                  devices: {
                    listActive: async () => [{ token: 'synthetic', environment: 'sandbox' }],
                    invalidate: async () => {},
                  },
                },
                notice,
              ),
          },
          { now, agentId },
        );
        expect(pushed).toMatchObject({ delivered: 'mail-action', pinged: true });
        expect(send).toHaveBeenCalledTimes(1);
        const alert = send.mock.calls[0]?.[0];
        if (securityNotice) {
          expect(alert?.data).not.toHaveProperty('mailResolutionVersion');
          const conversationId = alert?.data?.conversationId;
          if (!conversationId) throw new Error('Missing committed security conversation');
          const view = await getChatConversationView(chat, conversationId, {});
          const cardId = `security-incident:${securityNotice.incident.id}:r1`;
          const saved = view?.messages.find((message) =>
            JSON.stringify(message.parts).includes(cardId),
          );
          if (!saved) throw new Error('Missing saved security card');
          expect(saved.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  id: cardId,
                  securityReview: { id: securityNotice.incident.id, revision: 1, channelMessageId },
                }),
              }),
            ]),
          );
          const url = `http://localhost/api/mobile/v1/chat/security-card?${new URLSearchParams({
            conversationId,
            messageId: saved.id,
            cardId,
          })}`;
          const request = () =>
            new Request(url, {
              method: 'POST',
              headers: { ...authorization, 'content-type': 'application/json' },
              body: '{}',
            });
          expect((await readSecurityCard(new Request(url))).status).toBe(401);
          wiring.owner.mockResolvedValueOnce(randomUUID());
          expect((await decideSecurityCard(request())).status).toBe(404);
          const staleMessage = new URL(url);
          staleMessage.searchParams.set('messageId', randomUUID());
          expect(
            (await readSecurityCard(new Request(staleMessage, { headers: authorization }))).status,
          ).toBe(404);
          expect(
            await (await readSecurityCard(new Request(url, { headers: authorization }))).json(),
          ).toEqual({ status: 'available' });
          await setSource({ authenticated: false });
          expect((await decideSecurityCard(request())).status).toBe(404);
          expect(await email.securityIncidentForMessage(agentId, channelMessageId)).toMatchObject({
            disposition: 'unreviewed',
          });
          await setSource({ authenticated: true });
          const decisions = await Promise.all([
            decideSecurityCard(request()),
            decideSecurityCard(request()),
          ]);
          for (const result of decisions)
            expect(await result.json()).toEqual({ status: 'expected' });
          const settled = await email.securityIncidentForMessage(agentId, channelMessageId);
          expect(settled).toMatchObject({ disposition: 'expected', decisionRevision: 1 });
          expect(await (await decideSecurityCard(request())).json()).toEqual({
            status: 'expected',
          });
          expect(await email.securityIncidentForMessage(agentId, channelMessageId)).toEqual(
            settled,
          );
          const reopened = await readChat(
            new Request(
              `http://localhost/api/mobile/v1/chats/${conversationId}?messageId=${saved.id}`,
              { headers: authorization },
            ),
            { params: Promise.resolve({ id: conversationId }) },
          );
          expect(reopened.status).toBe(200);
          expect((await reopened.json()).messages).toContainEqual(
            expect.objectContaining({ id: saved.id, parts: saved.parts }),
          );
          expect(
            await (await readSecurityCard(new Request(url, { headers: authorization }))).json(),
          ).toEqual({ status: 'expected' });
          const newerChannel = `gmail:e4-${randomUUID()}`;
          const newer = {
            ...row,
            id: fixtureMailId(newerChannel),
            channelMessageId: newerChannel,
            providerMessageId: newerChannel,
          };
          if (postgres) await postgres.seedSource(newer);
          else await firestore?.doc('emailIngest', newer.id).set(encodeRecord(newer));
          expect((await observeSecurity(newerChannel, 'Fixture phone')).incident).toMatchObject({
            id: securityNotice.incident.id,
            revision: 2,
          });
          expect((await decideSecurityCard(request())).status).toBe(404);
          return;
        }
        if (action === 'security') throw new Error('Missing observed security incident');
        expect(alert).toMatchObject({
          category: 'ASSISTANT_MAIL_OBLIGATION',
          body: expect.stringContaining(title),
          data: { route: 'chat', agentId, mailResolutionVersion: '1' },
        });
        const { conversationId, messageId } = alert?.data ?? {};
        if (!conversationId || !messageId) throw new Error('Missing exact saved message address');
        const target = { agentId, conversationId, messageId, expectedVersion: 1 };
        const chatURL = `http://localhost/api/mobile/v1/chats/${conversationId}?messageId=${messageId}`;
        const chatResponse = await readChat(new Request(chatURL, { headers: authorization }), {
          params: Promise.resolve({ id: conversationId }),
        });
        expect(chatResponse.status).toBe(200);
        const view = (await chatResponse.json()) as { messages: { id: string }[] };
        const saved = view.messages.find((message) => message.id === messageId);
        const apply = (input: PulseMailResolutionTarget) =>
          decide({ decision: `${action}-notification`, ...input });
        expect(
          (
            await decide(
              { decision: `${action}-notification`, ...target },
              {
                authorization: 'Bearer wrong',
              },
            )
          ).status,
        ).toBe(401);
        if (action === 'resolve' && firestore && process.env.E8_MAIL_FIXTURE_DIR && alert) {
          const [owner, conversation, message, source] = await firestore.db.getAll(
            firestore.doc('agents', agentId),
            firestore.doc('conversations', conversationId),
            firestore.doc('messages', messageId),
            firestore.doc('emailIngest', id),
          );
          const apns = {
            aps: {
              alert: { title: alert.title, body: alert.body },
              category: alert.category,
            },
            ...alert.data,
          };
          await writeFile(
            join(process.env.E8_MAIL_FIXTURE_DIR, 'firestore-mail.apns'),
            JSON.stringify(apns),
          );
          await writeFile(
            join(process.env.E8_MAIL_FIXTURE_DIR, 'firestore-mail-fixture.json'),
            JSON.stringify({
              target,
              owner: decodeRecord(owner?.data()),
              conversation: decodeRecord(conversation?.data()),
              message: decodeRecord(message?.data()),
              source: decodeRecord(source?.data()),
            }),
          );
        }
        expect(JSON.stringify(saved)).toContain(title);
        expect(JSON.stringify(saved)).not.toContain(PULSE_MAIL_RESOLUTION_PART);

        for (const bad of [
          { ...target, agentId: randomUUID() },
          { ...target, conversationId: randomUUID() },
          { ...target, messageId: randomUUID() },
          { ...target, expectedVersion: 2 },
        ])
          expect((await apply(bad)).status).toBe(409);
        await setSource({ obligationVersion: 2 });
        expect((await apply(target)).status).toBe(409);
        await setSource({ obligationVersion: 1, actionable: false });
        expect((await apply(target)).status).toBe(409);
        await setSource({ actionable: true });
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 1, obligationStatus: 'open' },
        ]);

        const actionTime = new Date(+now + 60_000);
        const pulse = postgres ? postgresPulseRepository(postgres.db) : firestorePersistence?.pulse;
        const feedbackRange = {
          agentId,
          since: new Date(+now - 24 * 60 * 60_000),
          until: new Date(+actionTime + 1),
          limit: 10,
          source: 'pulse' as const,
        };
        if (!pulse?.readCardRatings) throw new Error('Missing saved Pulse feedback reader');
        expect(await pulse.readCardRatings(feedbackRange)).toEqual([]);
        if (action === 'snooze') {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(actionTime);
        }
        const cardDecision = (loseResponse = false) =>
          pulseMailCard(
            chat,
            {
              getEmailObligation: email.getEmailObligation.bind(email),
              decideEmailObligation: email.decideEmailObligation.bind(email),
              async resolvePulseMailObligation(...args) {
                const receipt = await email.resolvePulseMailObligation(...args);
                if (loseResponse && receipt) throw new Error('Synthetic lost card write response');
                return receipt;
              },
            },
            conversationId,
            messageId,
            {
              decision: action,
              expectedVersion: target.expectedVersion,
            },
          );
        const viaCard = action === 'snooze' ? await cardDecision(true) : undefined;
        const [first, repeat] = await Promise.all([apply(target), apply(target)]);
        expect(first.status).toBe(200);
        expect(repeat.status).toBe(200);
        const receipt = await first.json();
        expect(receipt).toMatchObject({
          status: action === 'resolve' ? 'resolved' : 'snoozed',
          version: 2,
          ...(action === 'resolve'
            ? { resolvedAt: expect.any(String) }
            : { snoozedUntil: expect.any(String) }),
        });
        expect(await repeat.json()).toEqual(receipt);
        expect(viaCard ?? (await cardDecision())).toMatchObject({
          confirmed: true,
          operationReceipt: receipt,
        });
        const competing = action === 'resolve' ? 'snooze-notification' : 'resolve-notification';
        expect((await decide({ decision: competing, ...target })).status).toBe(409);
        if (action === 'snooze') {
          expect(receipt.snoozedUntil).toBe(new Date(+actionTime + 24 * 60 * 60_000).toISOString());
          expect(await pulse.readCardRatings({ ...feedbackRange, until: actionTime })).toEqual([]);
          expect(await pulse.readCardRatings(feedbackRange)).toEqual([
            { kind: 'mail-action', verdict: null, snoozed: true },
          ]);
          expect(await pulse.readCardRatings({ ...feedbackRange, agentId: randomUUID() })).toEqual(
            [],
          );
          expect(
            await pulse.readCardRatings({ ...feedbackRange, source: 'morning-stack' }),
          ).toEqual([]);
          expect(await pulse.readCardRatings({ ...feedbackRange, source: undefined })).toEqual([
            { kind: 'mail-action', verdict: null },
          ]);
          const next = new Date(+now + 2 * 60 * 60_000);
          expect(
            (await readRatingPreferences(pulse.readCardRatings, agentId, next, 'pulse')).get(
              'mail-action',
            ),
          ).toBeCloseTo(1 - 0.2 / 3);
          const mailKey = 'mail-action:synthetic-next';
          const eventKey = 'event-lead:synthetic-next';
          const mail: PulseMoment = {
            key: mailKey,
            kind: 'mail-action',
            priority: 90,
            urgency: 0.4,
            text: 'Review the next fictional mail',
            card: { kind: 'proactive-alert', id: mailKey, category: 'email', title: 'Next mail' },
          };
          const event: PulseMoment = {
            key: eventKey,
            kind: 'event-lead',
            priority: 60,
            sourceConfidence: 0.68,
            text: 'Review the next fictional event',
            card: { kind: 'proactive-alert', id: eventKey, category: 'event', title: 'Next event' },
          };
          // The mail scores 0.70 without feedback. Snooze lowers it below the event's 0.68.
          const selected = await persistNextPulseMoment(pulse, {
            agentId,
            now: next,
            timeZone: 'UTC',
            observationFence: await pulse.observationFence(agentId),
            candidates: [mail, event],
            dailyCap: 6,
            rankingDedupeV2: true,
          });
          expect(selected.moment?.key).toBe(eventKey);
          if (!selected.notice) throw new Error('Missing ranked event notice');
          const [rankedNotice] =
            (await persistedChat.listMessagesByIds(agentId, selected.notice.conversationId, [
              selected.notice.messageId,
            ])) ?? [];
          expect(rankedNotice?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({ id: eventKey, title: 'Next event' }),
            }),
          );
          console.log(
            'D1_PULSE_MAIL_SNOOZE_RANK',
            JSON.stringify({
              driver,
              snoozedMessageId: messageId,
              snoozeOperationId: receipt.operationId,
              rankedMessageId: rankedNotice?.id,
              rankedKey: eventKey,
            }),
          );
          expect(
            await persistedChat.setMessageHidden(agentId, conversationId, messageId, true),
          ).toBe(true);
          expect(await pulse.readCardRatings(feedbackRange)).toEqual([]);
          expect(
            await persistedChat.setMessageHidden(agentId, conversationId, messageId, false),
          ).toBe(true);
          expect(await obligationReadback()).toMatchObject([
            { channelMessageId, obligationVersion: 2, obligationStatus: 'snoozed' },
          ]);
          expect(
            (await decide({ channelMessageId, decision: 'resolve', expectedVersion: 2 })).status,
          ).toBe(200);
          const recovered = await apply(target);
          expect(recovered.status).toBe(200);
          expect(await recovered.json()).toEqual(receipt);
          expect(await obligationReadback()).toMatchObject([
            { channelMessageId, obligationVersion: 3, obligationStatus: 'resolved' },
          ]);
          return;
        }
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 2, obligationStatus: 'resolved' },
        ]);
        expect(
          (await decide({ channelMessageId, decision: 'reopen', expectedVersion: 2 })).status,
        ).toBe(200);
        const retried = await apply(target);
        expect(retried.status).toBe(200);
        expect(await retried.json()).toEqual(receipt);
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 3, obligationStatus: 'open' },
        ]);
      } finally {
        vi.useRealTimers();
        if (postgres) await postgres.close();
        if (firestore) await disposeStore(firestore);
      }
    },
  );
}
