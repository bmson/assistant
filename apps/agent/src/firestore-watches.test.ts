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
  FirestoreWatchSuggestionRatingRepository,
  firestorePulseCardRatings,
  readFirestoreWatchSuggestionActivity,
} from '@assistant/firestore';
import { watchesModule } from '@assistant/modules';
import { emailObserverSourceId } from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { firestoreEmailIngestId } from '../../../packages/firestore/src/email-ingest-id.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { fireEffectDocumentId } from '../../../packages/firestore/src/watches.js';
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
          const messageId = published.get('id');
          const channel = published.get('channelMessageId');
          if (
            typeof messageId !== 'string' ||
            typeof channel !== 'string' ||
            !channel.startsWith('watch-suggest:')
          )
            throw new Error('Missing watch delivery channel');
          const fireId = channel.slice('watch-suggest:'.length);
          return {
            target: { messageId, conversationId },
            effect: store.doc(
              'watchFireEffects',
              fireEffectDocumentId(fireId, 'suggestion_message'),
            ),
            receipt: store.doc('messageChannelIds', channel),
            task,
            suggestion,
            suggestionId,
            published,
            source: store.doc(automated ? 'emailObserverSources' : 'messages', sourceId),
          };
        }

        const first = await publish();
        const ratings = new FirestoreWatchSuggestionRatingRepository(store, agentId);
        const unrated = { useful: 0, notUseful: 0, voteUnknown: 0 };
        const useful = { suggestionId: first.suggestionId, verdict: 'useful' } as const;
        const negative = { ...useful, verdict: 'not_useful' } as const;
        const rate = (vote: typeof useful | typeof negative) =>
          ratings.rate({ ...first.target, ...vote });
        const denied = async () => {
          expect(await ratings.read(first.target)).toEqual([]);
          expect(await rate(negative)).toBeNull();
        };
        expect(await ratings.read(first.target)).toEqual([
          { suggestionId: first.suggestionId, verdict: null },
        ]);
        const foreign = new FirestoreWatchSuggestionRatingRepository(store, randomUUID());
        expect(await foreign.read(first.target)).toEqual([]);
        expect(await foreign.rate({ ...first.target, ...useful })).toBeNull();
        expect(
          await ratings.rate({ ...first.target, ...useful, conversationId: randomUUID() }),
        ).toBeNull();
        expect(
          await ratings.rate({ ...first.target, ...useful, suggestionId: randomUUID() }),
        ).toBeNull();
        expect(await read()).toMatchObject({
          ...unrated,
          produced: 1,
          delivered: 1,
          dismissed: 0,
          knownCost: 1,
          reportedMicros: 17_000,
          unknownCost: 0,
        });
        expect(await decisions.decide(first.suggestionId, 'snoozed')).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({ ...unrated, dismissed: 0 });
        expect(await decisions.decide(first.suggestionId, 'dismissed')).toMatchObject({
          ok: true,
        });
        const dismissedAt = (await first.suggestion.ref.get()).get('updatedAt');
        expect(await decisions.decide(first.suggestionId, 'dismissed')).toMatchObject({
          ok: true,
        });
        expect((await first.suggestion.ref.get()).get('updatedAt')).toEqual(dismissedAt);
        expect(await read()).toMatchObject({ ...unrated, delivered: 1, dismissed: 1 });

        // Revising a vote changes neither the decision nor the message, even on retry.
        const firstRating = store.doc('pulseCardRatings', first.target.messageId);
        expect(await rate(negative)).toEqual(negative);
        const saved = (await firstRating.get()).data();
        if (!saved) throw new Error('Missing independent watch vote');
        const retryClock = vi.spyOn(store, 'now').mockReturnValue(new Date(Date.now() + 100));
        try {
          expect(await rate(negative)).toEqual(negative);
          expect((await firstRating.get()).data()).toEqual(saved);
        } finally {
          retryClock.mockRestore();
        }
        expect(await read()).toMatchObject({ ...unrated, notUseful: 1, dismissed: 1 });
        expect(await rate(useful)).toEqual(useful);
        const reopened = new FirestoreWatchSuggestionRatingRepository(store, agentId);
        expect(await reopened.read(first.target)).toEqual([useful]);
        expect((await first.suggestion.ref.get()).data()).toMatchObject({
          status: 'dismissed',
          updatedAt: dismissedAt,
        });
        expect((await first.published.ref.get()).data()).toEqual(first.published.data());
        expect(await read()).toMatchObject({
          ...unrated,
          useful: 1,
          dismissed: 1,
          reportedMicros: 17_000,
        });
        const privacy = store.doc('privacyErasureJobs', agentId);
        await privacy.set({ agentId, status: 'active' });
        try {
          await denied();
        } finally {
          await privacy.delete();
        }
        const chat = store.doc('conversations', conversationId);
        const compose = store.doc('tasks', first.task.id);
        const watchRef = store.doc('watches', watch.id);
        for (const [ref, mutation] of [
          [chat, { archivedAt: new Date() }],
          [compose, { archivedAt: new Date() }],
          [watchRef, { status: 'cancelled' }],
          [first.receipt, { messageId: randomUUID() }],
          [first.effect, { status: 'pending' }],
          [first.effect, { 'payload.summary': 'Another proposal' }],
          [first.effect, { 'result.channelMessageId': 'watch-suggest:another' }],
          [first.suggestion.ref, { sourceRef: 'watch:another' }],
          [first.published.ref, { text: 'A copied notice' }],
        ] as const) {
          const before = (await ref.get()).data();
          if (!before) throw new Error('Missing original watch evidence');
          await ref.update(mutation);
          try {
            await denied();
            expect(await read()).toMatchObject(unrated);
          } finally {
            await ref.set(before);
          }
        }
        expect(await reopened.read(first.target)).toEqual([useful]);

        // Old sends recovered without an original task still have exact saved delivery.
        await first.published.ref.update({ taskId: null });
        expect(await reopened.read(first.target)).toEqual([useful]);
        expect(await read()).toMatchObject({
          useful: 1,
          delivered: 1,
          dismissed: 1,
          knownCost: 0,
          unknownCost: 1,
        });
        await first.published.ref.update({ taskId: first.task.id });
        const copyId = randomUUID();
        const copy = store.doc('messages', copyId);
        await copy.set({ ...first.published.data(), id: copyId });
        const copied = { conversationId, messageId: copyId };
        expect(await ratings.read(copied)).toEqual([]);
        expect(await ratings.rate({ ...copied, ...negative })).toBeNull();
        await first.receipt.update({ messageId: copyId });
        try {
          expect(await ratings.rate({ ...copied, ...negative })).toBeNull();
        } finally {
          await first.receipt.update({ messageId: first.target.messageId });
        }
        await first.published.ref.update({ hiddenAt: new Date() });
        await denied();
        expect(await read()).toMatchObject({
          ...unrated,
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
        expect(await read()).toMatchObject({ ...unrated, useful: 1, dismissed: 1 });
        expect(await reopened.read(second.target)).toEqual([
          { suggestionId: second.suggestionId, verdict: null },
        ]);
        const acceptedVote = { suggestionId: second.suggestionId, verdict: 'not_useful' } as const;
        expect(await ratings.rate({ ...second.target, ...acceptedVote })).toEqual(acceptedVote);
        expect(await decisions.decide(second.suggestionId, 'accepted')).toEqual(accepted);
        expect(await reopened.read(second.target)).toEqual([acceptedVote]);
        expect(await reopened.read(first.target)).toEqual([useful]);
        expect(
          await firestorePulseCardRatings(store)({
            agentId,
            since: now,
            until: new Date(Date.now() + 1_000),
            limit: 1,
          }),
        ).toEqual([]);
        expect(await read()).toMatchObject({
          useful: 1,
          notUseful: 1,
          voteUnknown: 0,
          produced: 2,
          delivered: 2,
          dismissed: 1,
          knownCost: 2,
          reportedMicros: 34_000,
        });
        if (!accepted.ok || !accepted.taskId)
          throw new Error('Missing the separate accepted action task');
        const originalVote = (await firstRating.get()).data();
        if (!originalVote) throw new Error('Missing revised watch vote');
        for (const change of [
          { suggestionId: second.suggestionId },
          { messageId: second.target.messageId },
          { fireId: randomUUID() },
          { verdict: 'accepted' },
          { ratedAt: new Date(0) },
          { ratedAt: new Date(Date.now() + 60_000) },
        ]) {
          await firstRating.update(change);
          try {
            await denied();
            expect(await read()).toMatchObject({
              delivered: 2,
              dismissed: 1,
              useful: 0,
              notUseful: 1,
              voteUnknown: 1,
              knownCost: 2,
              reportedMicros: 34_000,
            });
          } finally {
            await firstRating.set(originalVote);
          }
        }
        expect(await reopened.read(first.target)).toEqual([useful]);
        await first.published.ref.update({ taskId: accepted.taskId });
        await denied();
        expect(await read()).toMatchObject({
          delivered: 2,
          dismissed: 1,
          knownCost: 1,
          unknownCost: 1,
        });
        await first.published.ref.update({ taskId: first.task.id });
        await first.source.update({ hiddenAt: new Date() });
        await denied();
        expect(await read()).toMatchObject({
          ...unrated,
          notUseful: 1,
          produced: 1,
          delivered: 1,
          dismissed: 0,
          knownCost: 1,
          reportedMicros: 17_000,
        });
        await second.source.delete();
        expect(await reopened.read(second.target)).toEqual([]);
        expect(
          await reopened.rate({ ...second.target, ...acceptedVote, verdict: 'useful' }),
        ).toBeNull();
        expect(await read()).toMatchObject({ ...unrated, produced: 0, delivered: 0, dismissed: 0 });

        await persistence.maintenance.purgeAgedHistory({
          now: new Date(Date.now() + 2 * 86_400_000),
          historyDays: 1,
          costDays: 0,
          batch: 20,
        });
        for (const { target, published } of [first, second]) {
          expect((await published.ref.get()).exists).toBe(false);
          expect((await store.doc('pulseCardRatings', target.messageId).get()).exists).toBe(false);
        }
      } finally {
        await disposeStore(store);
      }
    });
  },
);
