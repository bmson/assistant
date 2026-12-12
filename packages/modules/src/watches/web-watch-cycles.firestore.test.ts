import { randomUUID } from 'node:crypto';
import {
  createInstallationStore,
  FirestoreMessageRepository,
  FirestoreWatchRepository,
} from '@assistant/firestore';
import { describe, expect, it, vi } from 'vitest';
import type { WatchFireDeps } from './fire.js';
import { drainWatchFireEffects } from './fire.js';
import { pollDueWebWatches } from './web-watches.js';

const start = new Date('2026-10-07T12:00:00Z');
describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore repeated web-watch transitions',
  () => {
    it('reopens a stopped watch notice after its append response was lost', async () => {
      const store = createInstallationStore({
        projectId: 'demo-assistant-test',
        installationId: `stopped-watch-${randomUUID()}`,
      });
      try {
        const agentId = randomUUID();
        const watches = new FirestoreWatchRepository(store);
        const messages = new FirestoreMessageRepository(store);
        const watch = await watches.create({
          agentId,
          kind: 'web',
          tier: 'notify',
          name: 'Fictional rehearsal dates',
          match: { url: 'https://example.test', mode: 'change' },
          nextPollAt: start,
          pollIntervalSeconds: 60,
          state: { failures: 4 },
          maxFires: null,
          expiresAt: new Date(start.getTime() + 86_400_000),
        });
        const conversationId = watch.conversationId;
        if (!conversationId) throw new Error('Watch conversation missing');
        const append = messages.append.bind(messages);
        vi.spyOn(messages, 'append').mockImplementationOnce(async (input) => {
          await append(input);
          throw new Error('Synthetic response lost after committing');
        });
        const notifyOwner = vi.fn<WatchFireDeps['notifyOwner']>().mockResolvedValue(undefined);
        const deps = { watches, messages, notifyOwner };
        const fetch = async () => {
          throw new Error('Fictional fetch failure');
        };
        await Promise.all([
          pollDueWebWatches(deps, { now: start, fetch }),
          pollDueWebWatches(deps, { now: start, fetch }),
        ]);
        const channelMessageId = `web-watch-stopped:${watch.id}`;
        const [message] = (
          await store.collection('messages').where('channelMessageId', '==', channelMessageId).get()
        ).docs;
        if (!message) throw new Error('Stopped-watch notice missing');
        const messageId = message.get('id');
        expect(notifyOwner).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            savedMessageTarget: {
              kind: 'web-watch-stopped',
              agentId,
              conversationId: watch.conversationId,
              messageId,
            },
          }),
        );
        expect((await store.doc('watches', watch.id).get()).get('status')).toBe('expired');
        await expect(
          messages.readVisibleNoticeId({
            agentId: randomUUID(),
            conversationId,
            channelMessageId,
            text: message.get('text'),
          }),
        ).resolves.toBeNull();
      } finally {
        await store.db.terminate();
      }
    });

    it.each(['change', 'contains'] as const)(
      'keeps later %s transitions distinct while concurrent claims converge',
      async (mode) => {
        const store = createInstallationStore({
          projectId: 'demo-assistant-test',
          installationId: `web-cycles-${randomUUID()}`,
        });
        try {
          await store.doc('agents', 'owner').set({ id: 'owner' });
          const watches = new FirestoreWatchRepository(store);
          const watch = await watches.create({
            agentId: 'owner',
            kind: 'web',
            tier: 'notify',
            name: 'Repeated cycles',
            match: { url: 'https://example.test', mode, pattern: 'in stock' },
            nextPollAt: start,
            pollIntervalSeconds: 60,
            state: {},
            maxFires: 5,
            expiresAt: new Date(start.getTime() + 86_400_000),
          });
          const notices: string[] = [];
          const deps = {
            watches,
            messages: new FirestoreMessageRepository(store),
            notifyOwner: async ({ text }: { text: string }) => {
              notices.push(text);
            },
          };
          let text = 'Sold out';
          const fetch = async () => ({ text, finalUrl: 'https://example.test' });
          await pollDueWebWatches(deps, { now: start, fetch });
          for (const [minute, page] of [
            [5, 'In stock'],
            [10, 'Sold out'],
            [15, 'In stock'],
          ] as const) {
            text = page;
            const now = new Date(start.getTime() + minute * 60_000);
            await Promise.all([
              pollDueWebWatches(deps, { now, fetch }),
              pollDueWebWatches(deps, { now, fetch }),
            ]);
          }
          const expected = mode === 'contains' ? 2 : 3;
          const fires = await store.collection('watchFires').where('watchId', '==', watch.id).get();
          expect(fires.size).toBe(expected);
          expect(new Set(fires.docs.map((doc) => doc.get('triggerRef'))).size).toBe(expected);
          expect((await store.doc('watches', watch.id).get()).get('fireCount')).toBe(expected);
          expect(notices).toHaveLength(expected);
          expect(
            (
              await store
                .collection('messages')
                .where('conversationId', '==', watch.conversationId)
                .get()
            ).size,
          ).toBe(expected);
          const latestFire = fires.docs.reduce((latest, candidate) =>
            candidate.get('createdAt').toMillis() > latest.get('createdAt').toMillis()
              ? candidate
              : latest,
          );
          if (!latestFire) throw new Error('watch fire missing');
          const fireId = latestFire.get('id') as string;
          const effects = await watches.fireEffectsForFire('owner', fireId);
          expect(effects.map((effect) => effect.status).sort()).toEqual(['delivered', 'unknown']);
          const dashboardEffect = effects.find((effect) => effect.kind === 'dashboard_notice');
          if (!dashboardEffect) throw new Error('dashboard effect missing');
          expect(dashboardEffect.result).toMatchObject({
            conversationId: watch.conversationId,
            messageId: expect.any(String),
          });
          await store
            .doc('watchFireEffects', dashboardEffect.id)
            .update({ status: 'failed', updatedAt: new Date() });
          await drainWatchFireEffects(deps, 'owner', fireId, new Date());
          expect(
            (await watches.fireEffectsForFire('owner', fireId)).find(
              (effect) => effect.kind === 'dashboard_notice',
            )?.status,
          ).toBe('delivered');
        } finally {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        }
      },
      60_000,
    );
  },
);
