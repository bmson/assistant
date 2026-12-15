import { randomUUID } from 'node:crypto';
import { dismissPulseCard } from '@assistant/application/chat';
import {
  assertPostgresInstallationOwner,
  createPostgresApplicationChatPersistence,
  createPostgresNewsProfileRepository,
  createPostgresPrivacyErasureRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresPulseCardRatingRepository,
  postgresPulseCardRatings,
  proactiveMoments,
  pulseCardRatings,
  pulseMailFeedback,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreNewsProfileRepository,
  FirestoreApplicationChatPersistence,
  FirestorePrivacyErasureRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  firestorePulseCardRatings,
} from '@assistant/firestore';
import { importWorkspaceBundle } from '@assistant/firestore/workspace-migration';
import { newsRuleKey, validateMigrationReferences } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  type PulseMoment,
  persistNextPulseMoment,
  postgresPulseRepository,
} from '../../../packages/core/src/proactive/pulse.js';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'transfers exact Pulse card receipts, protects their identity, and erases them on both stores',
  async () => {
    const source = await createIsolatedTestDatabase();
    const destination = emulatorStore();
    try {
      const agentId = await assertPostgresInstallationOwner(source.db);
      const pulse = createPostgresPulseAdmissionRepository(source.db);
      const now = new Date('2026-11-27T12:00:00Z');
      const deliveredAt = new Date('2026-11-27T10:30:00Z');
      const range = { agentId, since: new Date('2026-11-27T10:00:00Z'), until: now, limit: 4 };
      const cardId = 'event-lead:synthetic-portable';
      const input = {
        agentId,
        now: deliveredAt,
        observationFence: await pulse.observationFence(agentId),
        pacing: {
          gapSince: new Date('2026-11-27T10:15:00Z'),
          windowSince: range.since,
          dailyCap: 6,
        },
        moment: { key: cardId, kind: 'event-lead', summary: 'Synthetic event' },
        notice: {
          text: 'Synthetic event',
          extraParts: [
            {
              type: 'data-card',
              data: {
                kind: 'proactive-alert',
                id: cardId,
                category: 'event',
                title: 'Synthetic event',
                pulseRatingAvailable: true,
              },
            },
          ],
        },
      };
      const delivery = await pulse.admitNotice(input);
      expect(await pulse.admitNotice(input)).toEqual({ status: 'already-said' });
      if (delivery.status !== 'persisted') throw new Error('Synthetic Pulse card not delivered');
      const target = {
        agentId,
        cardId,
        conversationId: delivery.conversationId,
        messageId: delivery.messageId,
      };
      const sourceRatings = createPostgresPulseCardRatingRepository(source.db);
      const pgNews = createPostgresNewsProfileRepository(source.db);
      const profile = {
        agentId,
        revision: randomUUID(),
        topics: ['Robotics'],
        places: [],
        feedUrl: 'https://harbor-vale.invalid/feed.xml',
        sourceAuthority: null,
      };
      const newsRules = [
        { kind: 'topic' as const, key: newsRuleKey('topic', 'robotics'), label: 'Robotics' },
      ];
      expect(await pgNews.save(profile, null, { rules: newsRules })).toBe(true);
      const beforePgRating = await pgNews.read(agentId);

      const choice = { expectedRevision: 0, operationId: randomUUID(), verdict: 'useful' as const };
      expect(
        await sourceRatings.rating({ ...target, cardId: 'event-lead:wrong-card' }, choice),
      ).toBeNull();
      const saved = await sourceRatings.rating(target, choice);
      expect(saved).toEqual({ receipt: { revision: 1, verdict: 'useful' }, conflict: false });

      expect(await pgNews.read(agentId)).toEqual(beforePgRating);

      const legacyMomentId = randomUUID();
      await source.db.insert(proactiveMoments).values({
        id: legacyMomentId,
        agentId,
        kind: 'event-lead',
        momentKey: 'event-lead:legacy-unlinked',
        summary: 'Legacy fixture with unknown rating eligibility',
        deliveredAt,
      });
      const destinationTarget = {
        projectId: 'demo-assistant-test',
        databaseId: '(default)',
        installationId: destination.installationId,
      };
      const bundle = await exportWorkspaceSnapshot({
        databaseUrl: source.databaseUrl,
        agentId,
        target: destinationTarget,
        tables: ['agents', 'conversations', 'messages', 'proactive_moments', 'pulse_card_ratings'],
      });
      expect(bundle.manifest.tables.pulse_card_ratings.count).toBe(1);
      expect(bundle.manifest.tables.proactive_moments.count).toBe(2);
      const invalidLink = bundle.records.map((record) =>
        record.table === 'pulse_card_ratings'
          ? { ...record, data: { ...record.data, cardId: 'event-lead:forged' } }
          : record,
      );
      expect(() => validateMigrationReferences(invalidLink, agentId)).toThrow(
        'Invalid Pulse card rating',
      );
      const invalidOwner = bundle.records.map((record) =>
        record.table === 'pulse_card_ratings'
          ? { ...record, data: { ...record.data, agentId: randomUUID() } }
          : record,
      );
      expect(() => validateMigrationReferences(invalidOwner, agentId)).toThrow();
      const transfer = { sourceAgentId: agentId, target: destinationTarget };
      expect(
        await importWorkspaceBundle(destination, bundle, { ...transfer, mode: 'write' }),
      ).toMatchObject({ verified: true });
      expect(
        await importWorkspaceBundle(destination, bundle, { ...transfer, mode: 'verify' }),
      ).toMatchObject({ verified: true });
      const restored = new FirestorePulseCardRatingRepository(destination);
      expect(await restored.rating(target)).toEqual(saved);
      expect(await restored.rating(target, choice)).toEqual(saved);

      const fsNews = createFirestoreNewsProfileRepository(destination);
      expect(await fsNews.save(profile, null, { rules: newsRules })).toBe(true);
      const beforeFsRating = await fsNews.read(agentId);
      for (const ratings of [sourceRatings, restored]) {
        const reasoned = {
          expectedRevision: 1,
          operationId: randomUUID(),
          verdict: 'not_useful',
          reason: 'wrong_or_outdated',
        } as const;
        const [first, repeat] = await Promise.all([
          ratings.rating(target, reasoned),
          ratings.rating(target, reasoned),
        ]);
        expect(first).toMatchObject({
          receipt: { verdict: 'not_useful', revision: 2 },
          conflict: false,
          feedback: {
            reason: reasoned.reason,
            operationId: reasoned.operationId,
            savedAt: expect.any(Date),
          },
        });
        expect(repeat).toEqual(first);
        expect(await ratings.rating(target)).toEqual(first);
        expect(await ratings.rating(target, { ...reasoned, reason: 'not_relevant' })).toEqual({
          ...first,
          conflict: true,
        });
        expect(await ratings.rating({ ...target, agentId: randomUUID() }, reasoned)).toBeNull();
        expect(
          await ratings.rating(target, {
            expectedRevision: 2,
            operationId: randomUUID(),
            verdict: 'useful',
          }),
        ).toMatchObject({ receipt: { verdict: 'useful', revision: 3 }, feedback: first?.feedback });
      }
      expect(await pgNews.read(agentId)).toEqual(beforePgRating);
      expect(await fsNews.read(agentId)).toEqual(beforeFsRating);

      expect(await restored.rating(target)).toMatchObject({
        receipt: { verdict: 'useful', revision: 3 },
      });
      expect(await restored.rating(target, choice)).toMatchObject({ conflict: true });
      const [pgVote] = await source.db
        .select({ ratedAt: pulseCardRatings.ratedAt })
        .from(pulseCardRatings)
        .where(eq(pulseCardRatings.messageId, target.messageId));
      const fsVote = decodeRecord<{ ratedAt: Date }>(
        (await destination.doc('pulseCardRatings', target.messageId).get()).data(),
      );
      for (const [read, ratedAt] of [
        [postgresPulseCardRatings(source.db), pgVote?.ratedAt],
        [firestorePulseCardRatings(destination), fsVote?.ratedAt],
      ] as const) {
        if (!ratedAt) throw new Error('Missing latest vote time');
        // A historical read cannot recover the overwritten vote from the latest receipt.
        expect(await read({ ...range, until: ratedAt })).toEqual([
          { kind: 'event-lead', verdict: null },
        ]);
        expect(await read({ ...range, until: new Date(+ratedAt + 1) })).toEqual([
          { kind: 'event-lead', verdict: 'useful' },
        ]);
      }

      const backdatedAt = new Date(+deliveredAt - 1);
      await source.db
        .update(pulseCardRatings)
        .set({ ratedAt: backdatedAt })
        .where(eq(pulseCardRatings.messageId, target.messageId));
      await destination.doc('pulseCardRatings', target.messageId).update({ ratedAt: backdatedAt });
      for (const read of [
        postgresPulseCardRatings(source.db),
        firestorePulseCardRatings(destination),
      ])
        expect(await read(range)).toEqual([{ kind: 'event-lead', verdict: null }]);

      expect(
        await firestorePulseCardRatings(destination)({ ...range, until: deliveredAt }),
      ).toEqual([]);
      expect(await postgresPulseCardRatings(source.db)({ ...range, until: deliveredAt })).toEqual(
        [],
      );
      expect(await restored.rating({ ...target, agentId: randomUUID() }, choice)).toBeNull();

      expect((await destination.doc('proactiveMoments', legacyMomentId).get()).exists).toBe(true);
      const pgChat = createPostgresApplicationChatPersistence(source.db);
      const fsChat = new FirestoreApplicationChatPersistence(destination, agentId);
      const dismissId = randomUUID();
      const dismiss = () =>
        dismissPulseCard(
          fsChat,
          new FirestorePulseCardRatingRepository(destination),
          target,
          dismissId,
        );
      expect(await dismissPulseCard(fsChat, restored, target, 'invalid')).toBeNull();
      expect(await restored.dismiss({ ...target, agentId: randomUUID() }, dismissId)).toBeNull();
      expect(
        await restored.dismiss({ ...target, cardId: 'event-lead:unrelated' }, dismissId),
      ).toBeNull();
      const conversation = destination.doc('conversations', target.conversationId);
      await conversation.update({ channel: 'email' });
      try {
        expect(await dismiss()).toBeNull();
      } finally {
        await conversation.update({ channel: 'chat' });
      }
      const [savedDismissal, replayed] = await Promise.all([dismiss(), dismiss()]);
      if (!savedDismissal) throw new Error('Missing explicit Firestore dismissal');
      expect(savedDismissal.operationId).toBe(dismissId);
      expect(replayed).toEqual(savedDismissal);
      expect(await restored.dismiss(target, randomUUID())).toEqual(savedDismissal);
      expect(await restored.rating(target)).toMatchObject({
        dismissal: savedDismissal,
        receipt: { revision: 3, verdict: 'useful' },
      });
      const later = new Date(+savedDismissal.dismissedAt + 1);
      const activity = firestorePulseCardRatings(destination);
      expect(await activity({ ...range, until: savedDismissal.dismissedAt })).toEqual([
        { kind: 'event-lead', verdict: null },
      ]);
      expect(await activity({ ...range, until: later })).toEqual([
        { kind: 'event-lead', verdict: null, dismissed: true },
      ]);
      expect(await activity({ ...range, until: later, source: 'pulse' })).toEqual([]);
      const ref = destination.doc('pulseCardRatings', target.messageId);
      const original = (await ref.get()).get('dismissal');
      await ref.update({ 'dismissal.cardId': 'event-lead:elsewhere' });
      try {
        expect(await dismiss()).toBeNull();
        expect(await activity({ ...range, until: later })).toEqual([
          { kind: 'event-lead', verdict: null, dismissed: null },
        ]);
      } finally {
        await ref.update({ dismissal: original });
      }
      for (const chat of [pgChat, fsChat])
        await chat.setMessageHidden(agentId, target.conversationId, target.messageId, true);
      const changed = {
        ...choice,
        expectedRevision: 3,
        verdict: 'not_useful' as const,
        operationId: randomUUID(),
      };
      expect(await sourceRatings.rating(target, changed)).toBeNull();
      expect(await restored.rating(target, changed)).toBeNull();
      expect(await dismiss()).toBeNull();
      expect(await activity({ ...range, until: later })).toEqual([]);
      // Activity only reports ratings bound to a currently visible saved card.
      expect(await postgresPulseCardRatings(source.db)(range)).toEqual([]);
      expect(await firestorePulseCardRatings(destination)(range)).toEqual([]);

      const pgErase = createPostgresPrivacyErasureRepository(source.db);
      await pgErase.erase();
      await pgErase.complete();
      const firestoreErase = new FirestorePrivacyErasureRepository(destination, agentId);
      await firestoreErase.erase();
      await firestoreErase.complete();
      expect(await sourceRatings.rating(target)).toBeNull();
      expect(await restored.rating(target)).toBeNull();
      expect(await postgresPulseCardRatings(source.db)(range)).toEqual([]);
      expect(await firestorePulseCardRatings(destination)(range)).toEqual([]);
      expect((await destination.doc('pulseCardRatings', target.messageId).get()).exists).toBe(
        false,
      );
      expect((await destination.doc('pulseMailFeedback', target.messageId).get()).exists).toBe(
        false,
      );
      expect(
        await source.db
          .select()
          .from(pulseMailFeedback)
          .where(eq(pulseMailFeedback.agentId, agentId)),
      ).toEqual([]);
    } finally {
      try {
        await disposeStore(destination);
      } finally {
        await source.close();
      }
    }
  },
  100_000,
);

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `uses only visible saved Pulse feedback to rank notices on ${driver}`,
    async () => {
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
      const store = driver === 'firestore' ? emulatorStore() : undefined;
      try {
        const agentId = sql ? await assertPostgresInstallationOwner(sql.db) : randomUUID();
        if (store) await store.doc('agents', agentId).set({ id: agentId, timezone: 'UTC' });
        const repository = sql
          ? postgresPulseRepository(sql.db)
          : store && new FirestorePulseRepository(store);
        const ratings = sql
          ? createPostgresPulseCardRatingRepository(sql.db)
          : store && new FirestorePulseCardRatingRepository(store);
        const chat = sql
          ? createPostgresApplicationChatPersistence(sql.db)
          : store && new FirestoreApplicationChatPersistence(store, agentId);
        if (!repository || !ratings || !chat) throw new Error('Missing synthetic Pulse store');
        const hour = 60 * 60_000;
        const deliveredAt = new Date(Date.now() - 3 * hour);
        const event = (key: string): PulseMoment => ({
          kind: 'event-lead',
          key,
          priority: 90,
          urgency: 0.4,
          text: 'Review the synthetic event',
          card: { kind: 'proactive-alert', id: key, category: 'event', title: 'Synthetic event' },
        });
        const promise = (key: string): PulseMoment => ({
          kind: 'commitment-due',
          key,
          priority: 60,
          urgency: 0.4,
          text: 'Review the synthetic promise',
          card: {
            kind: 'proactive-alert',
            id: key,
            category: 'commitment',
            title: 'Synthetic promise',
          },
        });
        const options = {
          agentId,
          timeZone: 'UTC',
          observationFence: await repository.observationFence(agentId),
          dailyCap: 6,
          rankingDedupeV2: true,
        };
        const choose = (now: Date, candidates: PulseMoment[]) =>
          persistNextPulseMoment(repository, { ...options, now, candidates });
        const sourceCard = event('event-lead:feedback-source');
        const { notice } = await choose(deliveredAt, [sourceCard]);
        if (!notice) throw new Error('Missing saved source card');
        const target = {
          agentId,
          conversationId: notice.conversationId,
          messageId: notice.messageId,
          cardId: sourceCard.key,
        };
        expect(
          await ratings.rating(target, {
            verdict: 'not_useful',
            reason: 'not_relevant',
            expectedRevision: 0,
            operationId: randomUUID(),
          }),
        ).toMatchObject({
          receipt: { verdict: 'not_useful', revision: 1 },
          conflict: false,
        });
        const now = new Date(Date.now() + 1_000);
        const upcoming = event('event-lead:next-choice');
        const deadline = promise('commitment-due:next-choice');
        expect(await choose(now, [upcoming, deadline])).toMatchObject({
          moment: { key: deadline.key },
        });
        expect(
          await chat.setMessageHidden(agentId, notice.conversationId, notice.messageId, true),
        ).toBe(true);
        expect(
          await choose(new Date(+now + 2 * hour), [
            upcoming,
            promise('commitment-due:hidden-vote'),
          ]),
        ).toMatchObject({ moment: { key: upcoming.key } });
        expect(
          await chat.setMessageHidden(agentId, notice.conversationId, notice.messageId, false),
        ).toBe(true);
        expect(
          await ratings.rating(target, {
            verdict: 'useful',
            expectedRevision: 1,
            operationId: randomUUID(),
          }),
        ).toMatchObject({
          receipt: { verdict: 'useful', revision: 2 },
          conflict: false,
        });
        const fresh = event('event-lead:recovered-choice');
        expect(
          await choose(new Date(+now + 4 * hour), [
            fresh,
            promise('commitment-due:recovered-choice'),
          ]),
        ).toMatchObject({ moment: { key: fresh.key } });
      } finally {
        if (store) await disposeStore(store);
        if (sql) await sql.close();
      }
    },
    90_000,
  );
}
