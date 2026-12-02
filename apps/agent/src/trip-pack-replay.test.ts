import { randomUUID } from 'node:crypto';
import {
  agents,
  createPostgresApplicationChatPersistence,
  type Db,
  emailBookingOccurrences,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreSituationPackMutationRepository,
  FirestoreSituationPackReadRepository,
  FirestoreSuggestionDecisionRepository,
} from '@assistant/firestore';
import { emailBookingKey, emailBookingOccurrenceId } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
import { commandSituationPack, listSituationPacks } from '../../../packages/core/src/situations.js';
import {
  acceptSuggestion,
  listOpenSuggestions,
} from '../../../packages/core/src/workflow/suggestions.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

// Same fictional departure as the matching KLM itinerary in briefing.test.ts.
const departure = '2026-10-09T20:45:00.000Z';
const lead = new Date('2026-10-02T07:00:00.000Z');
const timeZone = 'America/Los_Angeles';

describe.each(['postgres', 'firestore'] as const)('trip pack on %s', (driver) => {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    'proposes once through Pulse and blocks stale revisions at the approved pack write',
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
        throw new Error('Use pnpm test with an isolated target');
      const agentId = randomUUID();
      const owner = {
        id: agentId,
        name: 'Fixture Owner',
        email: 'trip-owner@example.test',
        timezone: timeZone,
        locale: 'en-US',
        workspacePrefix: `trip/${agentId}`,
      };
      let now = new Date(lead.getTime() - 1);
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const db = sql?.db ?? (null as unknown as Db);
      try {
        if (store) await store.doc('agents', agentId).set(encodeRecord(owner));
        else await db.insert(agents).values(owner);
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, {
              provider: 'synthetic',
              model: 'trip-pack',
              dimensions: 1536,
              revision: '1',
            })
          : undefined;
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, agentId)
          : createPostgresApplicationChatPersistence(db);
        const conversation = await chat.getOrCreatePrimaryConversation(agentId);
        const notifyOwner = vi.fn(async () => {
          throw new Error('Trip plans are in-app only');
        });
        const run = () => runPulse({ db, persistence, notifyOwner }, { agentId, now });
        const notices = async () => (await chat.listMessages(agentId, conversation.id))?.messages;
        const open = () => listOpenSuggestions(persistence?.suggestions ?? db, agentId, { now });
        const packs = () =>
          store
            ? new FirestoreSituationPackReadRepository(store).list(agentId)
            : listSituationPacks(db, agentId);
        const identity = 'FIXTURE-KLM-MATCH';
        const bookingKey = emailBookingKey(agentId, identity);
        const id = emailBookingOccurrenceId(agentId, bookingKey);
        const source = {
          id,
          agentId,
          bookingKey,
          version: 1,
          lifecycle: 'confirmed',
          sourceAuthenticated: true,
          sourceChannelMessageId: 'gmail:fixture-flight-time-matched',
          sourceReceivedAt: new Date('2026-09-27T07:00:00Z'),
          createdAt: now,
          updatedAt: now,
          dates: [
            {
              iso: departure,
              dateRole: 'event_start',
              what: 'KLM flight SFO to AMS',
              lifecycle: 'confirmed',
              bookingIdentity: identity,
            },
          ],
        };
        const put = async (row: typeof source) => {
          if (store) await store.doc('emailBookingOccurrences', row.id).set(encodeRecord(row));
          else
            await db.insert(emailBookingOccurrences).values(row).onConflictDoUpdate({
              target: emailBookingOccurrences.id,
              set: row,
            });
        };
        await put(source);
        expect(await run()).toMatchObject({ delivered: null });
        expect(await notices()).toEqual([]);

        now = lead;
        await put({ ...source, sourceAuthenticated: false });
        expect(await run()).toMatchObject({ delivered: null });
        await put({ ...source, dates: [{ ...source.dates[0]!, what: 'Hotel check-in' }] });
        expect(await run()).toMatchObject({ delivered: null });
        await put({ ...source, dates: [{ ...source.dates[0]!, iso: '2026-10-09T13:45:00' }] });
        expect(await run()).toMatchObject({ delivered: null });
        await put({ ...source, lifecycle: 'cancelled' });
        expect(await run()).toMatchObject({ delivered: null });
        expect(await notices()).toEqual([]);
        expect(await open()).toEqual([]);

        await put(source);
        const concurrent = await Promise.all([run(), run()]);
        expect(concurrent.filter((result) => result.delivered === 'trip-pack')).toHaveLength(1);
        const [notice] = (await notices()) ?? [];
        const [suggestion] = await open();
        if (!notice || !suggestion) throw new Error('Missing saved trip proposal');
        expect(suggestion).toMatchObject({
          sourceRef: `trip-pack:${bookingKey}`,
          bookingKey,
          bookingVersion: 1,
          expiresAt: new Date(departure),
        });
        expect(notice.parts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                id: suggestion.sourceRef,
                title: 'Trip plan · 2026-10-09',
                summary: expect.stringContaining('1:45'),
                details: [
                  expect.objectContaining({ value: expect.stringContaining('airport transfer') }),
                ],
              }),
            }),
            expect.objectContaining({ type: 'suggestion', suggestionId: suggestion.id }),
          ]),
        );
        expect(await packs()).toEqual([]);
        expect(notifyOwner).not.toHaveBeenCalled();
        now = new Date('2026-10-02T09:00:00Z');
        expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });

        const accepted = store
          ? await new FirestoreSuggestionDecisionRepository(store, agentId).decide(
              suggestion.id,
              'accepted',
              now,
            )
          : await acceptSuggestion(db, suggestion.id, { now });
        expect(accepted).toMatchObject({ ok: true, taskId: expect.any(String) });
        expect(await packs()).toEqual([]);
        const sourceInput =
          /with exactly these arguments: (\{.*\})\. These are planning notes/.exec(
            suggestion.proposedAction,
          )?.[1];
        if (!sourceInput) throw new Error('Missing exact offered arguments');
        const input: unknown = JSON.parse(sourceInput);
        const write = (version: number) => {
          const bookingSource = { bookingKey, version };
          return store
            ? new FirestoreSituationPackMutationRepository(store, agentId).command(input, {
                bookingSource,
              })
            : commandSituationPack(db, agentId, input, { bookingSource });
        };
        await put({
          ...source,
          version: 2,
          lifecycle: 'rescheduled',
          dates: [{ ...source.dates[0]!, lifecycle: 'rescheduled', iso: '2026-10-09T22:00:00Z' }],
        });
        expect(await write(1)).toMatchObject({ ok: false });
        expect(await packs()).toEqual([]);
        expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
        await put({ ...source, version: 3, lifecycle: 'cancelled' });
        expect(await write(1)).toMatchObject({ ok: false });
        expect(await run()).toMatchObject({ delivered: null });
        expect((await notices())?.map(({ id: messageId }) => messageId)).toEqual([notice.id]);
        expect(await packs()).toEqual([]);
      } finally {
        if (store) await disposeStore(store);
        await sql?.close();
      }
    },
    90_000,
  );
});
