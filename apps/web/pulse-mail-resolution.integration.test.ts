import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getChatConversationView } from '@assistant/application/chat';
import { decideOwnerEmailObligation } from '@assistant/application/email-obligations';
import { createPostgresNudgePolicyRepository } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreEmailSyncRepository,
  FirestoreNotificationOutboxRepository,
} from '@assistant/firestore';
import type { EmailSyncRepository, PulseMailResolutionTarget } from '@assistant/persistence';
import { PULSE_MAIL_RESOLUTION_PART, type Records } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { runPulse } from '../../packages/core/src/proactive/pulse.js';
import { decodeRecord, encodeRecord } from '../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../packages/modules/src/push/channel.js';
import { createPulseMailPostgresFixture } from '../agent/src/pulse-mail-postgres.fixture.js';

import { GET as readChat } from './app/api/mobile/v1/chats/[id]/route.js';
import {
  POST as decideObligation,
  GET as readObligations,
} from './app/api/mobile/v1/email-obligations/route.js';

const wiring = vi.hoisted(() => ({
  email: vi.fn(),
  owner: vi.fn(),
  chat: vi.fn(),
  bearer: 'e8-fictional-test-bearer',
}));
vi.mock('@/auth', () => ({ isAuthed: async () => false }));
vi.mock('@/lib/mobile-access-token', () => ({ getMobileAccessToken: async () => wiring.bearer }));
vi.mock('@/lib/server', () => ({
  getEmailObligationRepository: wiring.email,
  getChatApplication: () => ({ getChatConversation: wiring.chat }),
  assertPostgresInstallationOwner: wiring.owner,
  getDb: () => null,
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
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `publishes and replays the exact confirmed mail resolution on ${driver}`,
    { timeout: 60_000 },
    async () => {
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
          subject: title,
          category: 'personal',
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
        expect(
          await decideOwnerEmailObligation(email, {
            channelMessageId,
            decision: 'confirm_open',
            expectedVersion: 0,
            now: received,
          }),
        ).toBe(true);

        const send = vi
          .fn<ApnsClient['send']>()
          .mockResolvedValue({ ok: true, apnsId: 'fictional-apns' });
        const owner = { id: agentId, name: 'Fictional owner', timezone: 'UTC' };
        const persistence = firestore
          ? createFirestoreExecutionPersistence(firestore, agentId, SPACE)
          : undefined;
        const nudgePolicy = postgres
          ? createPostgresNudgePolicyRepository(postgres.db)
          : persistence?.nudgePolicy;
        if (!nudgePolicy) throw new Error('Missing installation notification policy');
        const pushed = await runPulse(
          {
            db: postgres?.db ?? ({} as PulseDatabase),
            ...(persistence ? { persistence } : {}),
            emailThreadReader: async ({ threadId }) => ({
              threadId,
              latestMessageId: providerMessageId,
              latestReceivedAt: received,
            }),
            notifyOwner: (notice) =>
              notifyOwnerByPush(
                {
                  owner: async () => owner,
                  admitAmbientSleepWindow: (id, now) => {
                    if (id !== owner.id) throw new Error('Wrong installation owner');
                    return nudgePolicy.evaluate(owner, {
                      urgency: 'ambient',
                      sleepWindowOnly: true,
                      now,
                    });
                  },
                  notificationOutbox: outbox,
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
        const resolve = (input: PulseMailResolutionTarget) =>
          decide({ decision: 'resolve-notification', ...input });
        expect(
          (
            await decide(
              { decision: 'resolve-notification', ...target },
              {
                authorization: 'Bearer wrong',
              },
            )
          ).status,
        ).toBe(401);
        if (firestore && process.env.E8_MAIL_FIXTURE_DIR && alert) {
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
          expect((await resolve(bad)).status).toBe(409);
        await setSource({ obligationVersion: 2 });
        expect((await resolve(target)).status).toBe(409);
        await setSource({ obligationVersion: 1, actionable: false });
        expect((await resolve(target)).status).toBe(409);
        await setSource({ actionable: true });
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 1, obligationStatus: 'open' },
        ]);

        const [first, repeat] = await Promise.all([resolve(target), resolve(target)]);
        expect(first.status).toBe(200);
        expect(repeat.status).toBe(200);
        const receipt = await first.json();
        expect(receipt).toMatchObject({
          status: 'resolved',
          version: 2,
          resolvedAt: expect.any(String),
        });
        expect(await repeat.json()).toEqual(receipt);
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 2, obligationStatus: 'resolved' },
        ]);
        expect(
          (await decide({ channelMessageId, decision: 'reopen', expectedVersion: 2 })).status,
        ).toBe(200);
        const retried = await resolve(target);
        expect(retried.status).toBe(200);
        expect(await retried.json()).toEqual(receipt);
        expect(await obligationReadback()).toMatchObject([
          { channelMessageId, obligationVersion: 3, obligationStatus: 'open' },
        ]);
      } finally {
        if (postgres) await postgres.close();
        if (firestore) await disposeStore(firestore);
      }
    },
  );
}
