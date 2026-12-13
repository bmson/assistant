import { createHash, randomUUID } from 'node:crypto';
import { watchSuggestionActivityView } from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, type ModelRouter } from '@assistant/core';
import { runWatchSuggest } from '@assistant/core/workflow/watch-suggest';
import type { Db } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createInstallationStore,
  FirestoreSuggestionDecisionRepository,
  readFirestoreWatchSuggestionActivity,
} from '@assistant/firestore';
import { watchesModule } from '@assistant/modules';
import { emailObserverSourceId } from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { firestoreEmailIngestId } from '../../../packages/firestore/src/email-ingest-id.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { matchEmailWatches } from '../../../packages/modules/src/watches/email-watches.js';

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore watches module composition',
  () => {
    const store = createInstallationStore({
      projectId: process.env.GCLOUD_PROJECT ?? 'demo-assistant-test',
      databaseId: '(default)',
      installationId: `watch-module-${Date.now()}`,
    });
    afterAll(() => store.db.terminate());

    it('creates through Firestore without touching the SQL compatibility handle', async () => {
      const registry = new ToolRegistry();
      const persistence = createFirestoreExecutionPersistence(store, 'agent-a', {
        provider: 'test',
        model: 'embedding',
        dimensions: 1536,
        revision: '1',
      });
      const sql = new Proxy(
        {},
        {
          get() {
            throw new Error('SQL watch persistence was touched');
          },
        },
      ) as Db;
      watchesModule.create({
        config: loadConfig({ ASSISTANT_MODULES: 'watches' }),
        db: sql,
        persistence,
        registry,
        router: {} as never,
        workspace: {} as never,
        workspacePrefix: 'workspace/test',
        workspaceRoot: '/tmp/test',
        repoRoot: '/tmp/test',
      });
      const tool = registry.get('watch.create')?.tool;
      if (!tool) throw new Error('watch.create was not registered');
      const result = (await tool.execute(
        {
          name: 'Recruiter',
          expectedSenderEmails: ['recruiter@example.com'],
          tier: 'notify',
          expiresInDays: 30,
        },
        {
          agentId: 'agent-a',
          db: sql,
          now: () => new Date('2026-09-19T12:00:00Z'),
        } as never,
      )) as { watchId: string };
      expect((await persistence.watches.list('agent-a')).map((watch) => watch.id)).toContain(
        result.watchId,
      );
    });

    it('runs and deduplicates watch.suggest without touching SQL', async () => {
      const agentId = `agent-${Date.now()}`;
      const now = new Date('2026-09-19T12:00:00Z');
      await store.doc('agents', agentId).set({
        id: agentId,
        name: 'Assistant',
        timezone: 'UTC',
        createdAt: now,
        updatedAt: now,
      });
      const persistence = createFirestoreExecutionPersistence(store, agentId, {
        provider: 'test',
        model: 'embedding',
        dimensions: 1536,
        revision: '1',
      });
      const watch = await persistence.watches.create({
        agentId,
        kind: 'email',
        tier: 'suggest',
        name: 'Recruiter reply',
        match: {},
        maxFires: null,
        expiresAt: new Date('2026-10-19T12:00:00Z'),
      });
      // Migrated legacy watches may be conversationless. Preserve the existing
      // dashboard behavior by surfacing their cards in Notifications.
      await store.doc('watches', watch.id).update({ conversationId: null });
      await persistence.watches.recordFire({
        watchId: watch.id,
        agentId,
        triggerRef: 'gmail:reply',
        summary: 'A recruiter replied.',
        excerpt: 'Can you meet Thursday afternoon?',
        now,
      });
      const sql = new Proxy(
        {},
        {
          get() {
            throw new Error('SQL watch suggestion persistence was touched');
          },
        },
      ) as Db;
      const router = {
        async object() {
          return {
            ok: true,
            modelId: 'test',
            degraded: false,
            object: {
              worthSuggesting: true,
              summary: 'The recruiter replied — propose two Thursday times?',
              proposedAction: 'Draft a reply proposing two Thursday afternoon times.',
            },
          };
        },
      } as unknown as ModelRouter;
      const run = () =>
        runWatchSuggest(
          { db: sql, router, persistence },
          { agentId, watchId: watch.id, triggerRef: 'gmail:reply' },
        );

      await expect(run()).resolves.toMatchObject({ suggested: true });
      await expect(run()).resolves.toMatchObject({ suggested: true });
      expect(
        (await store.collection('suggestions').where('agentId', '==', agentId).get()).size,
      ).toBe(1);
      const notifications = await store
        .collection('conversations')
        .where('agentId', '==', agentId)
        .where('title', '==', 'Notifications')
        .get();
      expect(notifications.size).toBe(1);
      const notification = notifications.docs[0];
      expect(notification?.get('trust')).toBe('assistant');
      expect(
        (
          await store
            .collection('messages')
            .where('conversationId', '==', notification?.get('id'))
            .get()
        ).size,
      ).toBe(1);
    });

    it('reopens the exact queued email watch proposal, separate decisions, and recorded compose cost', async () => {
      const store = emulatorStore();
      try {
        const agentId = randomUUID();
        const now = new Date();
        await store.doc('agents', agentId).set({
          id: agentId,
          name: 'Synthetic owner',
          timezone: 'UTC',
          createdAt: now,
          updatedAt: now,
        });
        const persistence = createFirestoreExecutionPersistence(store, agentId, {
          provider: 'test',
          model: 'embedding',
          dimensions: 1536,
          revision: '1',
        });
        const conversationId = await persistence.notifications.getOrCreate(agentId);
        const from = 'watch-fixture@example.test';
        const watch = await persistence.watches.create({
          agentId,
          conversationId,
          kind: 'email',
          tier: 'suggest',
          name: 'Synthetic course updates',
          match: { expectedSenderEmails: [from] },
          maxFires: null,
          expiresAt: new Date(+now + 60 * 60_000),
        });
        const notifier = vi.fn(async () => undefined);
        const router = {
          object: vi.fn(async (_role: string, { taskId }: { taskId?: string }) => {
            if (!taskId) throw new Error('Missing ordinary compose task');
            await persistence.costs.record({
              taskId,
              source: 'model',
              usd: 0.017,
              evidence: { basis: 'provider_reported', provider: 'synthetic' },
            });
            return {
              ok: true,
              modelId: 'test',
              degraded: false,
              object: {
                worthSuggesting: true,
                summary: 'The course moved — check the new time?',
                proposedAction: 'Read the approved course time.',
              },
            };
          }),
        } as unknown as ModelRouter;
        const db = new Proxy(
          {},
          {
            get() {
              throw new Error('SQL is unreachable');
            },
          },
        ) as Db;
        const deps = {
          db,
          router,
          persistence,
          dispatcher: {
            toolDefs: () => [],
            dispatch: () => {
              throw new Error('No provider tools expected');
            },
          } as unknown as ExecutorDeps['dispatcher'],
        };
        const read = async () =>
          watchSuggestionActivityView(
            await readFirestoreWatchSuggestionActivity(
              store,
              agentId,
              new Date(Date.now() + 1_000),
            ),
          );
        const decisions = new FirestoreSuggestionDecisionRepository(store, agentId);
        async function publish(automated = false) {
          const channelMessageId = `gmail:${randomUUID()}`;
          const body = 'The synthetic course moved to Thursday.';
          let sourceId: unknown;
          if (automated) {
            const automatedId = emailObserverSourceId(agentId, channelMessageId);
            sourceId = automatedId;
            await store.doc('emailObserverSources', automatedId).set({
              id: automatedId,
              agentId,
              channelMessageId,
              sourceKey: channelMessageId,
              privacyGeneration: null,
              body,
            });
          } else {
            await persistence.messages.append({
              conversationId,
              channelMessageId,
              role: 'user',
              origin: 'known_contact',
              text: body,
              parts: [{ type: 'text', text: body }],
            });
            sourceId = (await store.doc('messageChannelIds', channelMessageId).get()).get(
              'messageId',
            );
          }
          if (typeof sourceId !== 'string')
            throw new Error('Missing exact admitted source message');
          const ingestId = firestoreEmailIngestId(channelMessageId);
          await store.doc('emailIngest', ingestId).set({
            id: ingestId,
            agentId,
            channelMessageId,
            ingestMode: 'direct',
            authenticated: true,
            admittedSourceKind: automated ? 'automated_source' : 'message',
            admittedSourceId: sourceId,
          });
          const observe = () =>
            matchEmailWatches(
              {
                watches: persistence.watches,
                messages: persistence.messages,
                tasks: persistence.tasks,
                notifyOwner: notifier,
              },
              {
                agentId,
                messageId: sourceId,
                from,
                subject: 'Synthetic course change',
                body,
                authenticated: true,
              },
            );
          expect((await observe()).fired).toEqual([watch.id]);
          expect((await observe()).fired).toEqual([]);
          const event = `watch-suggest:${watch.id}:${sourceId}`;
          const taskKey = createHash('sha256').update(event).digest('hex');
          const taskId = (await store.doc('taskEventKeys', taskKey).get()).get('taskId');
          const task = typeof taskId === 'string' ? await persistence.tasks.getTask(taskId) : null;
          if (!task) throw new Error('Missing ordinary enqueued watch task');
          expect(task).toMatchObject({ agentId, trust: 'assistant', externalEventId: event });
          expect(await executeTask(deps, task.id)).toMatchObject({ outcome: 'done' });
          const suggestion = (
            await store
              .collection('suggestions')
              .where('agentId', '==', agentId)
              .where('sourceRef', '==', `watch:${watch.id}:gmail:${sourceId}`)
              .get()
          ).docs[0];
          if (!suggestion) throw new Error('Missing exact saved suggestion');
          const suggestionId = suggestion.get('id');
          if (typeof suggestionId !== 'string') throw new Error('Missing the saved suggestion ID');
          const published = (
            await store.collection('messages').where('taskId', '==', task.id).get()
          ).docs[0];
          if (!published) throw new Error('Missing exact saved proposal message');
          return {
            task,
            suggestion,
            suggestionId,
            published,
            source: store.doc(automated ? 'emailObserverSources' : 'messages', sourceId),
          };
        }

        const first = await publish();
        expect(await read()).toMatchObject({
          produced: 1,
          delivered: 1,
          dismissed: 0,
          knownCost: 1,
          reportedMicros: 17_000,
          unknownCost: 0,
        });
        expect(await decisions.decide(first.suggestionId, 'snoozed')).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({ dismissed: 0 });
        expect(await decisions.decide(first.suggestionId, 'dismissed')).toMatchObject({
          ok: true,
        });
        const dismissedAt = (await first.suggestion.ref.get()).get('updatedAt');
        expect(await decisions.decide(first.suggestionId, 'dismissed')).toMatchObject({
          ok: true,
        });
        expect((await first.suggestion.ref.get()).get('updatedAt')).toEqual(dismissedAt);
        expect(await read()).toMatchObject({ delivered: 1, dismissed: 1 });

        // Old sends recovered without an original task still have exact saved delivery.
        await first.published.ref.update({ taskId: null });
        expect(await read()).toMatchObject({
          delivered: 1,
          dismissed: 1,
          knownCost: 0,
          unknownCost: 1,
        });
        await first.published.ref.update({ taskId: first.task.id });
        const copyId = randomUUID();
        const copy = store.doc('messages', copyId);
        await copy.set({ ...first.published.data(), id: copyId });
        await first.published.ref.update({ hiddenAt: new Date() });
        expect(await read()).toMatchObject({
          produced: 1,
          delivered: 0,
          dismissed: 0,
          knownCost: 0,
        });
        await first.published.ref.update({ hiddenAt: null });
        await copy.delete();

        const second = await publish(true);
        const accepted = await decisions.decide(second.suggestionId, 'accepted');
        expect(accepted).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({
          produced: 2,
          delivered: 2,
          dismissed: 1,
          knownCost: 2,
          reportedMicros: 34_000,
        });
        if (!accepted.ok || !accepted.taskId)
          throw new Error('Missing the separate accepted action task');
        await first.published.ref.update({ taskId: accepted.taskId });
        expect(await read()).toMatchObject({
          delivered: 2,
          dismissed: 1,
          knownCost: 1,
          unknownCost: 1,
        });
        await first.published.ref.update({ taskId: first.task.id });
        await first.source.update({ hiddenAt: new Date() });
        expect(await read()).toMatchObject({
          produced: 1,
          delivered: 1,
          dismissed: 0,
          knownCost: 1,
          reportedMicros: 17_000,
        });
        await second.source.delete();
        expect(await read()).toMatchObject({ produced: 0, delivered: 0, dismissed: 0 });
      } finally {
        await disposeStore(store);
      }
    });
  },
);
