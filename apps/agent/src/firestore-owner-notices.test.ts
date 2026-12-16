import { randomUUID } from 'node:crypto';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { createOpenRouterModelProvider, ModelRouter } from '@assistant/core/model-router';
import {
  createFirestoreExecutionPersistence,
  createInstallationStore,
  firestoreGeneratedMailCardActivity,
  firestoreGeneratedMailCardCostPublications,
  firestoreGeneratedMailCardDismissals,
  rateGeneratedMailCard,
  readGeneratedMailCardRating,
} from '@assistant/firestore';
import {
  type EmailObserverClaim,
  type EmailObserverSource,
  emailObserverSourceId,
  emailObserverWorkId,
  generatedMailCardCompositionCost,
  generatedMailCardDeliveryKey,
  notificationDashboardMessageId,
  notificationLeg,
  notificationOutboxDeliveryKey,
  savedScheduledPublicationClaims,
} from '@assistant/persistence';
import type { GoogleClient } from '@assistant/tools';
import { MockLanguageModelV3 } from 'ai/test';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { firestoreEmailIngestId } from '../../../packages/firestore/src/email-ingest-id.js';
import { seedBudget } from '../../../packages/firestore/src/test-store.js';
import { drainEmailObservers } from '../../../packages/modules/src/email-observers.js';
import { googleDurableEmailObservers } from '../../../packages/modules/src/google/durable-email-observers.js';
import {
  applyPreparedEmailCard,
  prepareEmailCard,
} from '../../../packages/modules/src/google/email-cards.js';
import { type AgentDeps, agentServices } from './deps.js';

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(emulatorHost);

describe.skipIf(!localEmulator)(
  'Firestore agent dashboard notifier with PostgreSQL offline',
  () => {
    const agentId = randomUUID();
    const store = createInstallationStore({
      projectId: 'demo-assistant-test',
      installationId: `agent-notices-${randomUUID()}`,
    });
    const persistence = createFirestoreExecutionPersistence(store, agentId, {
      provider: 'openai',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      revision: 'test',
    });

    afterAll(async () => {
      await store.db.recursiveDelete(store.root);
      await store.db.terminate();
    });

    it('binds only new durable mail cards to saved Chat and preserves their first dismissal', async () => {
      const owner = randomUUID();
      const primaryId = randomUUID();
      const cardStore = createInstallationStore({
        projectId: 'demo-assistant-test',
        installationId: `mail-cards-${randomUUID()}`,
      });
      const worker = createFirestoreExecutionPersistence(cardStore, owner, {
        provider: 'synthetic',
        model: 'mail-card-fixture',
        dimensions: 1536,
        revision: 'test',
      });
      const phone = vi.fn(async () => notificationLeg('push', 'held', 'quiet-hours'));
      const deps = {
        config: { PERSISTENCE_DRIVER: 'firestore', FIRESTORE_AGENT_ID: owner },
        firestoreStore: cardStore,
        persistence: worker,
        modules: { emailObservers: [] },
        outOfBandNotifier: { notifyOwner: phone, notifyApprovals: phone },
        db: new Proxy(
          {},
          {
            get: () => {
              throw new Error('PostgreSQL must be unreachable');
            },
          },
        ),
      } as unknown as AgentDeps;
      const notifier = agentServices(deps).ownerNotifier;
      const read = () =>
        firestoreGeneratedMailCardDismissals(cardStore)(owner, new Date(Date.now() + 1_000));
      const readActivity = (agentId = owner) =>
        firestoreGeneratedMailCardActivity(cardStore, agentId, new Date(Date.now() + 1_000));
      const zero = { eligible: 0, dismissed: 0 };
      const eligible = { eligible: 1, dismissed: 0 };
      const dismissed = { eligible: 1, dismissed: 1 };
      const spec = {
        version: 1,
        title: 'Booking fixture',
        icon: 'hotel',
        accent: 'mint',
        accessibilityLabel: 'Booking fixture',
        sourceLabel: 'Email',
        facts: [
          { id: 'date', label: 'Check-in', value: 'October 9', source: 'Email', sensitive: false },
        ],
        blocks: [{ type: 'facts', factIds: ['date'] }],
        actions: [],
        refreshable: false,
      };
      async function work(
        fingerprint: string,
        status: 'prepared' | 'pending' = 'prepared',
        sourceKind: 'automated_source' | 'message' = 'automated_source',
      ) {
        const channelMessageId = `gmail:${randomUUID()}`;
        const body =
          'Reservation code: SYN123\nCheck-in: October 9\nCheck-out: October 12\nRoom: 12';
        const message =
          sourceKind === 'message'
            ? await worker.messages.append({
                conversationId: primaryId,
                role: 'user',
                origin: 'known_contact',
                channelMessageId,
                text: body,
                parts: [{ type: 'text', text: body }],
              })
            : null;
        if (sourceKind === 'message' && !message)
          throw new Error('Missing admitted source message');
        const sourceId = message?.id ?? emailObserverSourceId(owner, channelMessageId);
        const workId = emailObserverWorkId(owner, channelMessageId, 'google.email-card', 1);
        const source: EmailObserverSource = {
          agentId: owner,
          sourceId,
          messageId: message?.id ?? null,
          from: 'room@example.test',
          subject: 'Fixture reservation confirmation',
          body,
          contentTrust: 'known',
          authenticated: true,
          origin: null,
          ingestMode: 'direct',
          sourceVerification: 'authenticated',
          hasExternalOrUnknown: false,
        };
        const now = new Date();
        const claim = {
          id: workId,
          agentId: owner,
          sourceKey: channelMessageId,
          channelMessageId,
          sourceKind,
          observerKey: 'google.email-card',
          observerVersion: 1,
          workClass: 'paid_ambiguous',
          claimToken: randomUUID(),
          claimGeneration: 1,
          privacyGeneration: null,
          createdAt: now,
          updatedAt: now,
        } as EmailObserverClaim;
        const prepared = {
          kind: 'generated-card',
          id: randomUUID(),
          revisionId: randomUUID(),
          spec,
          sourceFingerprint: fingerprint,
          grounding: 'evidence',
        };
        const bodyRef = cardStore.doc(message ? 'messages' : 'emailObserverSources', sourceId);
        const workRef = cardStore.doc('emailObserverWork', workId);
        const ingestRef = cardStore.doc('emailIngest', firestoreEmailIngestId(channelMessageId));
        await Promise.all([
          ingestRef.set({
            agentId: owner,
            channelMessageId,
            admittedSourceId: sourceId,
            admittedSourceKind: sourceKind,
            ingestMode: 'direct',
            authenticated: true,
            fromEmail: source.from,
            subject: source.subject,
            contentTrust: 'known',
          }),
          !message &&
            bodyRef.set({
              id: sourceId,
              agentId: owner,
              sourceKey: channelMessageId,
              channelMessageId,
              privacyGeneration: null,
              body: source.body,
            }),
          workRef.set({
            ...claim,
            status,
            attemptCount: status === 'prepared' ? 1 : 0,
            claimToken: status === 'prepared' ? claim.claimToken : null,
            preparedResult: status === 'prepared' ? prepared : null,
            leaseExpiresAt: status === 'prepared' ? new Date(Date.now() + 60_000) : null,
            budgetReserved: false,
            budgetKey: null,
            budgetWindowStart: null,
          }),
        ]);
        return {
          source,
          claim,
          prepared,
          bodyRef,
          workRef,
          ingestRef,
          publish: (notifyOwner = notifier.notifyOwner) =>
            applyPreparedEmailCard(
              {
                router: deps.router,
                generatedCards: worker.generatedCards,
                notifications: worker.notifications,
                notifyOwner,
              },
              source,
              claim,
              prepared,
            ),
        };
      }
      try {
        await Promise.all([
          cardStore.doc('agents', owner).set({ id: owner, timezone: 'UTC' }),
          cardStore.doc('conversations', primaryId).set({
            id: primaryId,
            agentId: owner,
            channel: 'chat',
            isPrimary: true,
            archivedAt: null,
          }),
        ]);
        const manualId = randomUUID();
        const manualFingerprint = 'a'.repeat(64);
        const manual = await worker.generatedCards.createOrRevise({
          agentId: owner,
          id: manualId,
          revisionId: randomUUID(),
          conversationId: primaryId,
          sourceFingerprint: manualFingerprint,
          sourceLabel: 'Email',
          spec,
          expiresAt: null,
        });
        expect(await (await work(manualFingerprint)).publish()).toBe('complete');
        expect(await worker.generatedCards.dismiss(owner, manualId)).toBe(true);
        expect(await read()).toEqual(zero);
        expect(await readActivity()).toMatchObject({ produced: 0, ...zero });
        expect(
          (await cardStore.doc('generatedCards', manual.card.id).get()).get('emailPublication'),
        ).toBeUndefined();
        const pending = await work('b'.repeat(64));
        await pending.bodyRef.delete();
        await expect(pending.publish()).rejects.toThrow('Email observer effect fence');
        expect(await read()).toEqual(zero);

        const current = await work('c'.repeat(64));
        const { id, revisionId } = current.prepared;
        const target: Parameters<typeof readGeneratedMailCardRating>[2] = {
          cardId: id,
          revisionId,
          conversationId: primaryId,
          messageId: randomUUID(),
        };
        const noVotes = { useful: 0, notUseful: 0, unverifiedRatings: 0 };
        const negativeVote = { useful: 0, notUseful: 1, unverifiedRatings: 0 };
        const ratings = () => readGeneratedMailCardRating(cardStore, owner, target);
        const rate = (verdict: 'useful' | 'not_useful') =>
          rateGeneratedMailCard(cardStore, owner, { ...target, verdict });
        const expectUnavailable = async (candidate: typeof target = target, agentId = owner) => {
          expect(await readGeneratedMailCardRating(cardStore, agentId, candidate)).toBeNull();
          expect(
            await rateGeneratedMailCard(cardStore, agentId, { ...candidate, verdict: 'useful' }),
          ).toBeNull();
        };
        const complete = worker.notificationOutbox.complete.bind(worker.notificationOutbox);
        const settle = vi
          .spyOn(worker.notificationOutbox, 'complete')
          .mockImplementationOnce(async (completion) => {
            expect(completion.status).toBe('delivered');
            expect(await read()).toEqual(eligible);
            return complete(completion);
          });
        expect(
          await current.publish(async (input) => {
            expect(input.generatedMailCardNotice?.data).toEqual({ cardId: id, revisionId });
            const committed = await cardStore.doc('generatedCards', id).get();
            expect(committed.get('emailPublication')).toMatchObject({
              firstRevisionId: revisionId,
              observerWorkId: current.claim.id,
              sourceId: current.source.sourceId,
            });
            expect(await readActivity()).toMatchObject({ produced: 1, ...zero, ...noVotes });
            await expectUnavailable();
            return notifier.notifyOwner(input);
          }),
        ).toBe('complete');
        expect(settle).toHaveBeenCalledOnce();
        expect(await read()).toEqual(eligible);
        expect(await readActivity()).toMatchObject({ produced: 1, ...eligible });
        const ownerKey = notificationOutboxDeliveryKey(
          owner,
          generatedMailCardDeliveryKey(owner, current.source.sourceId),
        );
        const channelId = notificationDashboardMessageId(owner, ownerKey, 'dashboard');
        const channel = await cardStore.doc('messageChannelIds', channelId).get();
        const messageId = channel.get('messageId');
        target.messageId = messageId;
        expect(channel.get('conversationId')).toBe(primaryId);
        const published = await worker.generatedCards.get(owner, id);
        expect(published?.card.conversationId).not.toBe(primaryId);
        expect(published?.revision.id).toBe(revisionId);
        expect(await current.publish()).toBe('complete');
        expect(
          (await cardStore.collection('messages').where('channelMessageId', '==', channelId).get())
            .size,
        ).toBe(1);
        expect(await read()).toEqual(eligible);
        expect(phone).toHaveBeenCalled();

        const card = cardStore.doc('generatedCards', id);
        const message = cardStore.doc('messages', messageId);
        const phoneCalls = phone.mock.calls.length;
        const savedNotice = (await message.get()).data();
        expect(await ratings()).toEqual({ verdict: null });
        await expectUnavailable(target, randomUUID());
        await expectUnavailable({ ...target, conversationId: randomUUID() });
        await expectUnavailable({ ...target, messageId: randomUUID() });
        await expectUnavailable({ ...target, revisionId: randomUUID() });
        await expectUnavailable({ ...target, cardId: manualId });
        expect(await readActivity()).toMatchObject({ produced: 1, ...eligible, ...noVotes });
        expect(await rate('useful')).toBe('useful');
        const ratingRef = cardStore.doc('pulseCardRatings', messageId);
        const firstVote = await ratingRef.get();
        expect(firstVote.data()).toMatchObject({ source: 'generated-email-card', revisionId });
        expect(await rate('useful')).toBe('useful');
        expect((await ratingRef.get()).updateTime).toEqual(firstVote.updateTime);
        expect(await ratings()).toEqual({ verdict: 'useful' });
        expect(await readActivity()).toMatchObject({ ...eligible, useful: 1, notUseful: 0 });
        await ratingRef.update({ revisionId: randomUUID() });
        try {
          await expectUnavailable();
          expect(await read()).toEqual(eligible);
          expect(await readActivity()).toMatchObject({
            produced: 1,
            ...eligible,
            useful: 0,
            notUseful: 0,
            unverifiedRatings: 1,
          });
        } finally {
          await ratingRef.update({ revisionId });
        }
        expect(await ratings()).toEqual({ verdict: 'useful' });
        expect(await rate('not_useful')).toBe('not_useful');
        expect(await ratings()).toEqual({ verdict: 'not_useful' });
        expect(await readActivity()).toMatchObject({ produced: 1, ...eligible, ...negativeVote });
        expect(await read()).toEqual(eligible);
        expect((await message.get()).data()).toEqual(savedNotice);
        expect(phone).toHaveBeenCalledTimes(phoneCalls);

        // While the original revision is active, neither a hidden Chat notice nor
        // an inaccessible source can authorize a new vote, or count the old one.
        await message.update({ hiddenAt: new Date() });
        await expectUnavailable();
        expect(await readActivity()).toMatchObject({ produced: 1, ...zero, ...noVotes });
        await message.update({ hiddenAt: null });
        const chat = cardStore.doc('conversations', primaryId);
        await chat.update({ archivedAt: new Date() });
        await expectUnavailable();
        expect(await readActivity()).toMatchObject({ ...eligible, ...noVotes });
        await chat.update({ archivedAt: null });
        const copy = randomUUID();
        await cardStore.doc('messages', copy).set({ ...savedNotice, id: copy });
        await expectUnavailable();
        expect(await readActivity()).toMatchObject({
          ...eligible,
          useful: 0,
          notUseful: 0,
          unverifiedRatings: 1,
        });
        await cardStore.doc('messages', copy).delete();
        const sourceBody = (await current.bodyRef.get()).data();
        if (!sourceBody) throw new Error('Missing original observer source');
        await current.bodyRef.delete();
        await expectUnavailable();
        expect(await readActivity()).toMatchObject({ produced: 0, ...zero, ...noVotes });
        await current.bodyRef.set(sourceBody);
        expect(await ratings()).toEqual({ verdict: 'not_useful' });
        const now = new Date();
        expect(await worker.generatedCards.dismiss(randomUUID(), id, now, revisionId)).toBe(false);
        expect(await worker.generatedCards.dismiss(owner, id, now, randomUUID())).toBe(false);
        expect(await worker.generatedCards.dismiss(owner, id, now, revisionId)).toBe(true);
        expect(
          await worker.generatedCards.dismiss(owner, id, new Date(+now + 30_000), revisionId),
        ).toBe(true);
        expect((await card.get()).get('emailPublication.firstDismissal.revisionId')).toBe(
          revisionId,
        );
        expect(
          (await card.get()).get('emailPublication.firstDismissal.dismissedAt').toDate(),
        ).toEqual(now);
        expect(await worker.generatedCards.get(owner, id)).toBeNull();
        expect(await read()).toEqual(dismissed);
        await expectUnavailable();
        expect(await readActivity()).toMatchObject({ produced: 1, ...dismissed, ...negativeVote });

        expect(await (await work('c'.repeat(64))).publish()).toBe('complete');
        expect(await worker.generatedCards.get(owner, id)).toBeNull();
        const revised = await worker.generatedCards.createOrRevise({
          agentId: owner,
          id: randomUUID(),
          revisionId: randomUUID(),
          conversationId: primaryId,
          sourceFingerprint: 'c'.repeat(64),
          sourceLabel: 'Email',
          spec: { ...spec, title: 'Explicit owner re-save' },
          expiresAt: null,
        });
        expect(revised.card.id).toBe(id);
        expect(revised.revision.id).not.toBe(revisionId);
        await expectUnavailable();
        await expectUnavailable({ ...target, revisionId: revised.revision.id });
        expect(await worker.generatedCards.dismiss(owner, id, new Date(), revisionId)).toBe(false);
        expect(await current.publish()).toBe('complete');
        expect(
          (await card.get()).get('emailPublication.firstDismissal.dismissedAt').toDate(),
        ).toEqual(now);
        expect(await read()).toEqual(dismissed);
        const copyId = randomUUID();
        const copiedMessage = cardStore.doc('messages', copyId);
        await copiedMessage.set({ ...(await message.get()).data(), id: copyId });
        await message.update({ hiddenAt: now });
        expect(await read()).toEqual(zero);
        expect(await readActivity()).toMatchObject({ produced: 1, ...zero, ...noVotes });
        await message.update({ hiddenAt: null });
        await copiedMessage.delete();
        const admission = (await current.ingestRef.get()).data();
        if (!admission) throw new Error('Expected canonical provider admission');
        const copiedIngest = cardStore.doc('emailIngest', randomUUID());
        await copiedIngest.set(admission);
        await current.ingestRef.delete();
        expect(await read()).toEqual(zero);
        await current.ingestRef.set(admission);
        await copiedIngest.delete();
        expect(await read()).toEqual(dismissed);
        await current.workRef.update({
          status: 'complete',
          preparedResult: null,
          deliveryKey: null,
        });
        expect(await read()).toEqual(dismissed);
        await current.bodyRef.delete();
        expect(await read()).toEqual(zero);
        expect(await readActivity()).toMatchObject({ produced: 0, ...zero });

        const handlers = googleDurableEmailObservers({} as GoogleClient).filter(
          ({ identity }) => identity.key === 'google.email-card',
        );
        const model = vi.fn(async () => ({ ok: false, attempts: [], decision: { mode: 'park' } }));
        const drain = (limit: number) =>
          drainEmailObservers(
            {
              ...agentServices(deps),
              config: { GENERATIVE_CARDS_ENABLED: true, EMAIL_OBSERVER_MAX_PAID_PER_DAY: limit },
              durableEmailObservers: handlers,
              router: { object: model },
              operationalReady: async () => true,
            } as never,
            owner,
          );
        const capped = await work('d'.repeat(64), 'pending');
        expect(await drain(0)).toMatchObject({ skippedBudget: 1, claimed: 0 });
        expect(model).not.toHaveBeenCalled();
        expect((await capped.workRef.get()).get('status')).toBe('skipped_budget');
        const budgetHeld = await work('e'.repeat(64), 'pending');
        expect(await drain(20)).toMatchObject({ skippedBudget: 1, claimed: 1 });
        expect(model).toHaveBeenCalledOnce();
        expect((await budgetHeld.workRef.get()).data()).toMatchObject({
          status: 'retryable_failed',
          lastErrorCode: 'email_observer_budget_blocked',
        });
        const pendingWork = await work('f'.repeat(64), 'pending');
        const ambiguous = await work('0'.repeat(64), 'pending');
        await ambiguous.workRef.update({ status: 'unknown', lastErrorCode: 'observer_threw' });
        const report = await readActivity();
        expect(report).toMatchObject({
          produced: 0,
          ...zero,
          observer: { observerCap: 1, modelBudget: 1 },
        });
        await Promise.all([pendingWork.bodyRef.delete(), ambiguous.bodyRef.delete()]);
        expect((await readActivity()).observer?.unresolved).toBe(
          (report.observer?.unresolved ?? 0) - 2,
        );
        expect(await readActivity(randomUUID())).toMatchObject({
          produced: 0,
          ...zero,
          observer: { observerCap: 0, modelBudget: 0, unresolved: 0 },
        });

        await seedBudget(cardStore);
        let truncateNext = false;
        const modelResponse = new MockLanguageModelV3({
          doGenerate: async () => {
            const reason = truncateNext ? 'length' : 'stop';
            truncateNext = false;
            return {
              content: [{ type: 'text', text: JSON.stringify({ cardable: true, card: spec }) }],
              finishReason: { unified: reason, raw: undefined },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
              warnings: [],
            };
          },
        });
        const router = new ModelRouter(worker.modelRouting, 'synthetic-key', 'off', {
          ...createOpenRouterModelProvider('synthetic-key'),
          normalizeUsage: () => ({ costUsd: 0.017, inputTokens: 1, outputTokens: 1 }),
        });
        vi.spyOn(router, 'route').mockImplementation(async (_role, options) => ({
          ok: true,
          model: modelResponse,
          modelId: options?.forceFallback ? 'synthetic/fallback' : 'synthetic/primary',
          degraded: options?.forceFallback === true,
          thinking: false,
          decision: { mode: 'primary' },
          params: {},
          promptCostPerMTok: 1,
          completionCostPerMTok: 1,
        }));
        await expect(
          router.object('rewrite', {
            prompt: 'Synthetic unrelated provider charge.',
            schema: z.object({ cardable: z.boolean() }),
          }),
        ).resolves.toMatchObject({ ok: true });
        const [unrelated] = (await cardStore.collection('costReservations').get()).docs;
        if (!unrelated) throw new Error('Missing independent taskless reservation');
        expect(unrelated.data()).toMatchObject({ status: 'reconciled', taskId: null });
        const readCosts = (agentId = owner) =>
          firestoreGeneratedMailCardCostPublications(
            cardStore,
            agentId,
            new Date(Date.now() + 1_000),
          );
        const totals = async () => proactivePublishingCostsView([], await readCosts()).emailCards;
        const sources = [];
        if (!worker.emailSync) throw new Error('Missing email observer repository');
        const emailSync = worker.emailSync;
        const claimAt = new Date();
        const day = new Date(
          Date.UTC(claimAt.getUTCFullYear(), claimAt.getUTCMonth(), claimAt.getUTCDate()),
        );
        async function claimCard(id: string) {
          const result = await emailSync.claimEmailObserver({
            agentId: owner,
            id,
            token: randomUUID(),
            now: new Date(),
            leaseMs: 60_000,
            expectedPrivacyGeneration: null,
            paidBudget: {
              budgetKey: 'google.email-card',
              observerKey: 'google.email-card',
              windowStart: day,
              windowEnd: new Date(+day + 86_400_000),
              limit: 20,
            },
          });
          if (result.kind !== 'claimed') throw new Error('Missing exact observer claim');
          return result.claim;
        }
        for (const sourceKind of ['message', 'automated_source'] as const) {
          const sourceWork = await work('1'.repeat(64), 'pending', sourceKind);
          const claim = await claimCard(sourceWork.claim.id);
          const source = await emailSync.loadEmailObserverSource(claim);
          if (!source) throw new Error('Missing admitted email card source');
          const before = modelResponse.doGenerateCalls.length;
          truncateNext = true;
          const outcome = await prepareEmailCard({ router }, source, claim);
          if (outcome.kind !== 'prepared')
            throw new Error(`Unexpected card preparation: ${outcome.kind}`);
          expect(modelResponse.doGenerateCalls).toHaveLength(before + 2);
          const result = z
            .object({
              id: z.string(),
              revisionId: z.string(),
              sourceFingerprint: z.string(),
              emailCompositionCost: generatedMailCardCompositionCost,
            })
            .parse(outcome.result);
          expect(result.emailCompositionCost.reservationIds).toHaveLength(2);
          expect(result.emailCompositionCost.reservationIds).not.toContain(unrelated.get('id'));
          expect(
            await emailSync.prepareEmailObserver({
              id: claim.id,
              agentId: claim.agentId,
              claimToken: claim.claimToken,
              claimGeneration: claim.claimGeneration,
              expectedPrivacyGeneration: claim.privacyGeneration,
              now: new Date(),
              result: outcome.result,
            }),
          ).toBe(true);
          await sourceWork.workRef.update({ leaseExpiresAt: new Date(Date.now() - 1_000) });
          const resumed = await claimCard(claim.id);
          expect(resumed.status).toBe('prepared');
          const notifyWithoutChat = vi.fn(async () =>
            notificationLeg('push', 'held', 'quiet-hours'),
          );
          const publish = () =>
            applyPreparedEmailCard(
              {
                router,
                generatedCards: worker.generatedCards,
                notifications: worker.notifications,
                notifyOwner: notifyWithoutChat,
              },
              source,
              resumed,
              resumed.preparedResult,
            );
          expect(await publish()).toBe('complete');
          expect(await publish()).toBe('complete');
          expect(modelResponse.doGenerateCalls).toHaveLength(before + 2);
          expect(await read()).toEqual(zero);
          const revision = cardStore.doc('generatedCardRevisions', result.revisionId);
          expect((await revision.get()).get('emailCompositionCost')).toEqual(
            result.emailCompositionCost,
          );

          await worker.generatedCards.createOrRevise({
            id: randomUUID(),
            revisionId: randomUUID(),
            agentId: owner,
            sourceFingerprint: result.sourceFingerprint,
            conversationId: primaryId,
            sourceLabel: 'Email',
            expiresAt: null,
            spec: { ...spec, title: 'Edited synthetic card' },
          });
          expect((await revision.get()).get('emailCompositionCost')).toEqual(
            result.emailCompositionCost,
          );
          sources.push({ sourceWork, result, revision });
        }
        expect(await readCosts(randomUUID())).toEqual([]);
        expect(savedScheduledPublicationClaims(await readCosts())).toEqual([]);
        expect(await totals()).toMatchObject({ saved: 2, known: 2, reportedMicros: 68_000 });
        const [messageCost, automatedCost] = sources;
        if (!messageCost || !automatedCost) throw new Error('Both source types are required');

        const [firstAttempt] = automatedCost.result.emailCompositionCost.reservationIds;
        if (!firstAttempt) throw new Error('Missing exact model attempt');
        const unsettled = cardStore.doc('costReservations', firstAttempt);
        await unsettled.update({ status: 'unknown' });
        expect(await totals()).toMatchObject({
          known: 1,
          unknown: 1,
          partialReportedMicros: 17_000,
        });
        await unsettled.update({ status: 'reconciled' });

        await automatedCost.revision.update({
          emailCompositionCost: {
            ...automatedCost.result.emailCompositionCost,
            reservationIds: [unrelated.get('id')],
          },
        });
        expect(await totals()).toMatchObject({ known: 1, unknown: 1, reportedMicros: 34_000 });
        await automatedCost.revision.update({ emailCompositionCost: null });
        expect(await totals()).toMatchObject({ known: 1, unknown: 1, provenZero: 0 });
        await automatedCost.revision.update({
          emailCompositionCost: automatedCost.result.emailCompositionCost,
        });
        await messageCost.sourceWork.bodyRef.update({ hiddenAt: new Date() });
        expect(await totals()).toMatchObject({ saved: 1, known: 1, reportedMicros: 34_000 });
        await automatedCost.sourceWork.bodyRef.delete();
        expect(await readCosts()).toEqual([]);
        console.log('H3_GENERATED_MAIL_CARD_DISMISSAL', id, revisionId, messageId);
      } finally {
        await cardStore.db.recursiveDelete(cardStore.root);
        await cardStore.db.terminate();
      }
    });

    it('delivers owner updates and approval summaries into the owner chat without SQL', async () => {
      const primaryId = randomUUID();
      const workId = randomUUID();
      const taskId = randomUUID();
      await Promise.all([
        store.doc('agents', agentId).set({ id: agentId, timezone: 'UTC' }),
        store.doc('conversations', primaryId).set({
          id: primaryId,
          agentId,
          channel: 'chat',
          isPrimary: true,
          archivedAt: null,
          title: 'Primary',
        }),
        store.doc('tasks', taskId).set({ id: taskId, agentId }),
      ]);
      const phone = vi.fn(async () => {});
      const deps = {
        config: { PERSISTENCE_DRIVER: 'firestore', FIRESTORE_AGENT_ID: agentId },
        firestoreStore: store,
        db: new Proxy(
          {},
          {
            get: () => {
              throw new Error('PostgreSQL must be unreachable');
            },
          },
        ),
        persistence,
        modules: { emailObservers: [] },
        outOfBandNotifier: { notifyOwner: phone, notifyApprovals: phone },
      } as unknown as AgentDeps;
      const notifier = agentServices(deps).ownerNotifier;
      await notifier.notifyOwner({ text: 'Task finished', taskId, conversationId: workId });
      await notifier.notifyApprovals([
        {
          taskId,
          conversationId: primaryId,
          shortCode: 'A1',
          summary: 'Already visible',
          purpose: 'Continue work',
        },
        {
          taskId,
          conversationId: workId,
          shortCode: 'A2',
          summary: 'Needs review',
          purpose: 'Continue work',
        },
      ]);
      const messages = await store
        .collection('messages')
        .where('conversationId', '==', primaryId)
        .get();
      expect(messages.size).toBe(2);
      expect(messages.docs.map((doc) => doc.get('text'))).toEqual(
        expect.arrayContaining(['Task finished', expect.stringContaining('1 action is waiting')]),
      );
      // The dashboard write comes first; the policy-gated phone legs follow (#409).
      expect(phone).toHaveBeenCalledTimes(2);
    });
  },
);
