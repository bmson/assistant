import { randomUUID } from 'node:crypto';
import { getChatConversationView } from '@assistant/application/chat';
import { profileMemoryCommands } from '@assistant/application/profile';
import { runBriefing } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  memories,
  readPostgresSavedBriefing,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreProfileMemoryCommandPersistence,
  embeddingSpaceKey,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  DAILY_BRIEFING,
  giftThankYouPartType,
  giftThankYouReceiptKeys,
  parseGiftThankYouReference,
  type Records,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const zone = 'America/Los_Angeles';
const space = { provider: 'synthetic', model: 'gift-thank-you', revision: '1', dimensions: 1536 };

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves one private thank-you after a confirmed arrival on ${driver}`,
    async () => {
      let now = new Date('2031-12-30T15:45:00Z');
      const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = pg ? null : emulatorStore(() => now);
      const db = pg?.db as Db;
      const ownerId = pg ? await assertPostgresInstallationOwner(db) : randomUUID();
      const setDay = (day: string) => {
        now = new Date(`${day}T15:45:00Z`);
        vi.setSystemTime(now);
      };
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        setDay('2031-12-30');
        const repo = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        const taskTemplate = { type: 'scheduled', job: 'briefing.compose' };
        if (store) {
          await store.doc('agents', ownerId).set({
            id: ownerId,
            email: 'owner@example.test',
            name: 'Fictional owner',
            timezone: zone,
            createdAt: now,
            updatedAt: now,
          });
          await repo.ensure({
            agentId: ownerId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: now,
            taskTemplate,
          });
        } else {
          await db.update(agents).set({ timezone: zone }).where(eq(agents.id, ownerId));
          await db.update(schedules).set({ enabled: false });
          await db
            .update(schedules)
            .set({ enabled: true, nextRunAt: now, lastRunAt: null })
            .where(eq(schedules.name, DAILY_BRIEFING));
        }
        const runtime = () =>
          store
            ? createFirestoreExecutionPersistence(store, ownerId, space)
            : createPostgresExecutionPersistence(db);
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, ownerId)
          : createPostgresApplicationChatPersistence(db);
        const editor = profileMemoryCommands(
          store ? createFirestoreProfileMemoryCommandPersistence(store, space) : db,
          {
            embed: async () => [
              Array.from({ length: space.dimensions }, (_, i) => Number(i === 0)),
            ],
            embedWithIdentity: async () => ({
              embeddings: [Array.from({ length: space.dimensions }, (_, i) => Number(i === 0))],
              embeddingSpaceKey: embeddingSpaceKey(space),
            }),
          },
        );
        const note = async (
          name: string,
          content: string,
          identityAuthority: 'owner' | 'inferred' = 'owner',
          existingContactId?: string,
        ) => {
          const id = existingContactId ?? randomUUID();
          const person = { id, name, identityAuthority, trust: 'known' };
          if (!existingContactId) {
            if (store) await store.doc('contacts', id).set(person);
            else await db.insert(contacts).values(person);
          }
          expect(
            await editor.createMemory({
              subjectContactId: id,
              content,
              domain: 'relationships',
              importance: '3',
              pinned: false,
            }),
          ).toEqual({});
          const row = store
            ? (await store.collection('memories').where('subjectContactId', '==', id).get()).docs
                .map((doc) => decodeRecord<Records['memories']>(doc.data()))
                .find((memory) => memory.content === content)
            : (
                await db
                  .select()
                  .from(memories)
                  .where(and(eq(memories.agentId, ownerId), eq(memories.content, content)))
              )[0];
          if (!row) throw new Error('Missing saved People note');
          if (!store)
            await db.update(memories).set({ createdAt: now }).where(eq(memories.id, row.id));
          expect(row).toMatchObject({
            agentId: ownerId,
            subjectContactId: id,
            ownerConfirmed: true,
            source: 'manual',
          });
          return { row, id };
        };
        const notifyOwner = vi.fn(async () => {
          throw new Error('Unexpected phone notice');
        });
        const draft = vi.fn(async () => {
          throw new Error('Unexpected briefing model call');
        });
        const run = (
          task: Pick<Records['tasks'], 'id' | 'trigger'>,
          heartbeat?: () => Promise<void>,
        ) =>
          runBriefing(
            {
              db,
              persistence: runtime(),
              notifyOwner,
              heartbeat,
              router: { object: draft } as unknown as Parameters<typeof runBriefing>[0]['router'],
            },
            { agentId: ownerId, taskId: task.id, trigger: task.trigger, now },
          );
        const fire = async (day: string) => {
          setDay(day);
          const [queued] = await runScheduleBatch(repo, zone, { now });
          const task =
            queued?.schedule === DAILY_BRIEFING
              ? await runtime().executionContext.getTask(ownerId, queued.taskId)
              : null;
          if (!task) throw new Error('Missing scheduled morning briefing');
          return task;
        };
        const publication = (id: string) =>
          store
            ? readFirestoreSavedBriefing(store, ownerId, id)
            : readPostgresSavedBriefing(db, ownerId, id);
        const cursor = async (key: string) =>
          store
            ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
              )[0]?.cursor;
        const quiet = async (
          task: Awaited<ReturnType<typeof fire>>,
          heartbeat?: () => Promise<void>,
        ) => {
          expect((await run(task, heartbeat)).outcome?.kind).toBe('quiet');
          expect(await publication(task.id)).toBeNull();
        };

        await note('Unknown Fixture', 'Gift from Unknown Fixture may have arrived.');
        await note('Later Fixture', 'Gift from Later Fixture arrived on 2032-01-12.');
        await note(
          'Unconfirmed Fixture',
          'Gift from Unconfirmed Fixture arrived on 2031-12-30.',
          'inferred',
        );
        await note('Different Fixture', 'Gift from Other Fixture arrived on 2031-12-30.');
        await quiet(await fire('2031-12-30'));

        const canceled = await note(
          'Canceled Fixture',
          'Gift from Canceled Fixture arrived on 2031-12-31.',
        );
        const cancel = vi.fn(async () => {
          expect(
            await editor.correctMemory(
              canceled.row.id,
              'The gift from Canceled Fixture was canceled.',
            ),
          ).toEqual({});
        });
        await quiet(await fire('2031-12-31'), cancel);
        expect(cancel).toHaveBeenCalledTimes(1);

        const first = await note('Avery Fixture', 'Gift from Avery Fixture arrived on 2031-12-31.');
        await note('Avery Fixture', 'A different person with that name has an unconfirmed gift.');
        const task = await fire('2032-01-01');
        const duplicate = (
          await runtime().tasks.createTask({
            agentId: ownerId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: task.trigger,
          })
        ).task;
        const attempts = await Promise.all([run(task), run(duplicate)]);
        expect(attempts.filter((row) => row.delivered)).toHaveLength(1);
        const winner = attempts[0]?.delivered ? task : duplicate;
        const saved = await publication(winner.id);
        if (!saved) throw new Error('Missing durable thank-you publication');
        const message = (
          await chat.listMessagesByIds(ownerId, saved.conversationId, [saved.messageId])
        )?.[0];
        if (!message) throw new Error('Missing stored thank-you message');
        expect(JSON.stringify(message)).not.toContain('Avery Fixture');
        const part = (message.parts as Array<{ type: string; data?: unknown }>).find(
          (value) => value.type === giftThankYouPartType,
        );
        const reference = parseGiftThankYouReference(part?.data);
        expect(reference).toMatchObject({
          contactId: first.id,
          memoryId: first.row.id,
          arrival: '2031-12-31',
        });
        if (!reference) throw new Error('Missing source-bound arrival reference');
        const keys = giftThankYouReceiptKeys(ownerId, reference);
        expect(await Promise.all(keys.map(cursor))).toEqual([saved.messageId, saved.messageId]);
        const reopen = () => getChatConversationView(chat, saved.conversationId, { now });
        const view = await reopen();
        expect(JSON.stringify(view?.messages)).toContain('Thank Avery Fixture for the gift');
        expect(JSON.stringify(view?.messages)).not.toContain(reference.contentHash);
        expect((await run(winner)).outcome).toEqual({
          kind: 'delivered',
          messageId: saved.messageId,
        });

        await note(
          'Avery Fixture',
          'GIFT FROM Avery Fixture arrived on 2031-12-31.',
          'owner',
          first.id,
        );
        await quiet(await fire('2032-01-02'));
        await editor.forgetMemory(first.row.id);
        expect(JSON.stringify((await reopen())?.messages)).not.toContain('Thank Avery Fixture');
        expect(await Promise.all(keys.map(cursor))).toEqual([saved.messageId, saved.messageId]);

        const withdrawn = await note(
          'Withdrawn Fixture',
          'Gift from Withdrawn Fixture arrived on 2032-01-03.',
        );
        const forget = vi.fn(() => editor.forgetMemory(withdrawn.row.id));
        await quiet(await fire('2032-01-03'), forget);
        expect(forget).toHaveBeenCalledTimes(1);
        expect(notifyOwner).not.toHaveBeenCalled();
        expect(draft).not.toHaveBeenCalled();
        console.log(
          'D6_THANK_YOU_READBACK',
          JSON.stringify({
            driver,
            saved,
            reference,
            keys,
            view: view?.messages.find((row) => row.id === saved.messageId),
            cancellationWithheld: true,
            forgottenBeforePublish: true,
            forgottenOnReopen: true,
            phoneCalls: notifyOwner.mock.calls,
          }),
        );
      } finally {
        vi.useRealTimers();
        if (store) await disposeStore(store);
        await pg?.close();
      }
    },
    120_000,
  );
}
