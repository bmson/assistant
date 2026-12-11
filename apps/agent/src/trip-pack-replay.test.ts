import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agents,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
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
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
import { commandSituationPack, listSituationPacks } from '../../../packages/core/src/situations.js';
import {
  acceptSuggestion,
  dismissSuggestion,
  listOpenSuggestions,
} from '../../../packages/core/src/workflow/suggestions.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

// Same fictional departure as the matching KLM itinerary in briefing.test.ts.
const departure = '2026-10-09T20:45:00.000Z';
const lead = new Date('2026-10-02T07:00:00.000Z');
const timeZone = 'America/Los_Angeles';

const cases = [
  'seven-day lead and stale writes',
  'reschedule replacement',
  'authenticated reschedule supersedes a pending proposal',
  'dismissal survives reschedule',
] as const;
describe.each(['postgres', 'firestore'] as const)('trip pack on %s', (driver) => {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST).each(cases)(
    '%s',
    async (scenario) => {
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
        const observeBooking = async (dates: typeof source.dates, receivedAt: Date) => {
          const repository =
            persistence?.emailSync ?? createPostgresEmailSyncRepository(db, agentId);
          const messageId = randomUUID();
          const staged = await repository.beginForwardedIngest({
            agentId,
            mailbox: owner.email,
            providerMessageId: messageId,
            providerThreadId: 'fictional-trip-thread',
            providerReceivedAt: receivedAt,
            channelMessageId: `gmail:${messageId}`,
            conversationId: conversation.id,
            fromEmail: 'travel@example.test',
            fromName: 'Travel',
            subject: 'Fictional flight booking update',
            contentTrust: 'known',
            authenticated: true,
            category: 'travel',
            importance: 3,
            actionable: false,
            reason: '',
            dates: [],
          });
          const token = randomUUID();
          expect(await repository.claimIngestScore(agentId, staged.id, token, null)).toBe(true);
          await repository.prepareIngestScore(
            agentId,
            staged.id,
            token,
            {
              category: 'travel',
              importance: 3,
              actionable: false,
              reason: 'Explicit lifecycle for the same fictional flight.',
              dates,
              cardCandidate: true,
              nextStep: null,
              securityEvidence: null,
            },
            null,
          );
        };
        const nativeLifecycle =
          scenario === 'authenticated reschedule supersedes a pending proposal';
        if (nativeLifecycle) await observeBooking(source.dates, source.sourceReceivedAt);
        else await put(source);
        expect(await run()).toMatchObject({ delivered: null });
        expect(await notices()).toEqual([]);

        now = lead;
        if (!nativeLifecycle) {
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
        }
        const concurrent = await Promise.all([run(), run()]);
        expect(concurrent.filter((result) => result.delivered === 'trip-pack')).toHaveLength(1);
        const [notice] = (await notices()) ?? [];
        const [suggestion] = await open();
        if (!notice || !suggestion) throw new Error('Missing saved trip proposal');
        const evidence = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (scenario === 'seven-day lead and stale writes' && evidence)
          writeFileSync(
            join(evidence, `${driver}-trip-pack-parts.json`),
            JSON.stringify(notice.parts),
          );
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

        const revised = {
          ...source,
          version: 2,
          lifecycle: 'rescheduled',
          dates: [{ ...source.dates[0]!, lifecycle: 'rescheduled', iso: '2026-10-09T22:00:00Z' }],
        };
        if (scenario === 'dismissal survives reschedule') {
          const dismissed = store
            ? (
                await new FirestoreSuggestionDecisionRepository(store, agentId).decide(
                  suggestion.id,
                  'dismissed',
                  now,
                )
              ).ok
            : await dismissSuggestion(db, suggestion.id, { now });
          expect(dismissed).toBe(true);
          await put(revised);
          expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
          expect(await open()).toEqual([]);
          expect((await notices())?.map(({ id }) => id)).toEqual([notice.id]);
          return;
        }

        const accept = (id: string) =>
          store
            ? new FirestoreSuggestionDecisionRepository(store, agentId).decide(id, 'accepted', now)
            : acceptSuggestion(db, id, { now });
        if (scenario === 'authenticated reschedule supersedes a pending proposal') {
          await observeBooking(revised.dates, now);
          expect(await open()).toEqual([]);
          expect(await run()).toMatchObject({ delivered: 'trip-pack', suggested: true });
          const [current] = await open();
          if (!current) throw new Error('Missing replacement for superseded proposal');
          expect(current).toMatchObject({
            sourceRef: `trip-pack:${bookingKey}:r2`,
            bookingKey,
            bookingVersion: 2,
          });
          expect((await notices())?.flatMap(({ parts }) => parts)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: 'suggestion', suggestionId: suggestion.id }),
              expect.objectContaining({ type: 'suggestion', suggestionId: current.id }),
            ]),
          );
          expect(await accept(suggestion.id)).toMatchObject({ ok: false });
          expect(await accept(current.id)).toMatchObject({ ok: true });
          expect(await packs()).toEqual([]);
          return;
        }

        const accepted = await accept(suggestion.id);
        expect(accepted).toMatchObject({ ok: true, taskId: expect.any(String) });
        expect(await packs()).toEqual([]);
        const write = (proposedAction: string, version: number) => {
          const sourceInput =
            /with exactly these arguments: (\{.*\})\. These are planning notes/.exec(
              proposedAction,
            )?.[1];
          if (!sourceInput) throw new Error('Missing exact offered arguments');
          const input: unknown = JSON.parse(sourceInput);
          const bookingSource = { bookingKey, version };
          return store
            ? new FirestoreSituationPackMutationRepository(store, agentId).command(input, {
                bookingSource,
              })
            : commandSituationPack(db, agentId, input, { bookingSource });
        };

        if (scenario === 'reschedule replacement') {
          await put({ ...revised, dates: [{ ...revised.dates[0]!, iso: departure }] });
          expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
          await put({ ...revised, version: 3 });
          const replacements = await Promise.all([run(), run()]);
          expect(replacements.filter(({ delivered }) => delivered === 'trip-pack')).toHaveLength(1);
          const [current] = await open();
          if (!current) throw new Error('Missing current trip proposal');
          expect(current).toMatchObject({
            bookingKey,
            bookingVersion: 3,
            sourceRef: `trip-pack:${bookingKey}:r3`,
          });
          expect((await notices())?.flatMap(({ parts }) => parts)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: 'suggestion', suggestionId: current.id }),
            ]),
          );
          expect(await write(suggestion.proposedAction, 1)).toMatchObject({ ok: false });
          expect(await accept(current.id)).toMatchObject({ ok: true });
          expect(await write(current.proposedAction, 3)).toMatchObject({ ok: true });
          expect(await packs()).toEqual([
            expect.objectContaining({
              data: expect.objectContaining({
                items: [
                  expect.objectContaining({ details: expect.stringContaining('3:00') }),
                  expect.objectContaining({ title: 'Review departure preparations' }),
                ],
              }),
            }),
          ]);
          now = new Date('2026-10-02T11:00:00Z');
          await put({
            ...revised,
            version: 4,
            dates: [{ ...revised.dates[0]!, iso: '2026-10-09T23:00:00Z' }],
          });
          expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
          expect(await notices()).toHaveLength(2);
          expect(await open()).toEqual([]);
          expect(notifyOwner).not.toHaveBeenCalled();
          return;
        }

        // The baseline case isolates the original seven-day and stale-write behavior.
        await put(revised);
        expect(await write(suggestion.proposedAction, 1)).toMatchObject({ ok: false });
        expect(await packs()).toEqual([]);
        await put({ ...source, version: 3, lifecycle: 'cancelled' });
        expect(await write(suggestion.proposedAction, 1)).toMatchObject({ ok: false });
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
