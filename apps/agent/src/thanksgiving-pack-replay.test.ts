import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agents,
  createPostgresApplicationChatPersistence,
  type Db,
  proactiveMoments,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreSituationPackMutationRepository,
  FirestoreSituationPackReadRepository,
  FirestoreSuggestionDecisionRepository,
} from '@assistant/firestore';
import type { ApplicationChatPersistence, Records } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { postgresPulseRepository, runPulse } from '../../../packages/core/src/proactive/pulse.js';
import type { ThanksgivingPackSources } from '../../../packages/core/src/proactive/thanksgiving-pack.js';
import { commandSituationPack, listSituationPacks } from '../../../packages/core/src/situations.js';
import {
  acceptSuggestion,
  dismissSuggestion,
  listOpenSuggestions,
} from '../../../packages/core/src/workflow/suggestions.js';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { scoreReplayCase } from './proactive-replay-score.js';

// The dates and calendar IDs are from the saved F7 fictional provider fixture.
const timezone = 'America/Los_Angeles';
const start = new Date('2026-11-16T08:00:00Z');
const deadline = new Date('2026-11-17T07:59:59.999Z');
const momentKey = 'thanksgiving-pack:2026';
const thanksgiving = {
  eventId: 'thanksgiving',
  calendarId: 'holidays',
  calendar: 'Holidays',
  summary: 'Thanksgiving Day',
  start: '2026-11-26',
  end: '2026-11-27',
  allDay: true,
  status: 'confirmed',
};
const fallBreak = {
  eventId: 'fall-break',
  calendarId: 'cedar',
  calendar: 'Cedar',
  summary: 'Fall break',
  start: '2026-11-23',
  end: '2026-11-28',
  allDay: true,
  status: 'confirmed',
};

describe.each(['postgres', 'firestore'] as const)('Thanksgiving pack replay on %s', (driver) => {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    'shows one proposal in the owner conversation and scores late delivery after pacing',
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
        throw new Error('Use pnpm test with an isolated target');
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const db = sql?.db ?? (null as unknown as Db);
      try {
        for (const paced of [false, true]) {
          let now = new Date(start.getTime() - 1);
          const agentId = randomUUID();
          const owner = {
            id: agentId,
            name: 'Fictional Owner',
            email: `${agentId}@example.test`,
            timezone,
            locale: 'en-US',
            workspacePrefix: `replay/${agentId}`,
          };
          const store = driver === 'firestore' ? emulatorStore(() => now) : null;
          try {
            if (store) await store.doc('agents', agentId).set(encodeRecord(owner));
            else await db.insert(agents).values(owner);
            const persistence = store
              ? createFirestoreExecutionPersistence(store, agentId, {
                  provider: 'synthetic',
                  model: 'thanksgiving-pack',
                  dimensions: 1536,
                  revision: '1',
                })
              : undefined;
            const pulse = persistence?.pulse ?? postgresPulseRepository(db);
            const chat: ApplicationChatPersistence = store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
            const conversation = await chat.getOrCreatePrimaryConversation(agentId);
            const notices = async () => {
              const page = await chat.listMessages(agentId, conversation.id);
              expect(page).not.toBeNull();
              return (
                page?.messages.filter((message) =>
                  (message.parts as { type: string; data?: { id?: string } }[])?.some(
                    (part) => part.type === 'data-card' && part.data?.id === momentKey,
                  ),
                ) ?? []
              );
            };
            const ledger = async () => {
              const rows = store
                ? (
                    await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
                  ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
                : await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.agentId, agentId));
              return rows.filter((row) => row.momentKey === momentKey);
            };
            const open = () =>
              listOpenSuggestions(persistence?.suggestions ?? db, agentId, { now });
            const packs = () =>
              store
                ? new FirestoreSituationPackReadRepository(store).list(agentId)
                : listSituationPacks(db, agentId);
            let complete = true;
            let schoolEvents = [fallBreak];
            const read = vi.fn<ThanksgivingPackSources['read']>(async (input) => {
              expect(input.agentId).toBe(agentId);
              if (input.query === 'Thanksgiving') {
                expect(input.calendarIds).toEqual(['holidays']);
                return { complete: true, events: [thanksgiving] };
              }
              expect(input.calendarIds).toEqual(['cedar']);
              expect(input.timeMin.toISOString()).toBe('2026-11-23T08:00:00.000Z');
              expect(input.timeMax.toISOString()).toBe('2026-11-30T08:00:00.000Z');
              return { complete, events: schoolEvents };
            });
            const notifyOwner = vi.fn(async () => {
              throw new Error('Thanksgiving planning must remain in app');
            });
            const run = () =>
              runPulse(
                {
                  db,
                  persistence,
                  notifyOwner,
                  thanksgivingPackSources: {
                    holidayCalendarId: 'holidays',
                    schoolCalendarIds: ['cedar'],
                    read,
                  },
                },
                { agentId, now },
              );
            const quiet = async () => {
              expect(await notices()).toEqual([]);
              expect(await ledger()).toEqual([]);
              expect(await open()).toEqual([]);
            };

            if (paced) {
              now = new Date('2026-11-17T07:50:00Z');
              const receipt = await pulse.admitNotice({
                agentId,
                now,
                observationFence: await pulse.observationFence(agentId),
                pacing: { gapSince: new Date(start), windowSince: new Date(start), dailyCap: 6 },
                moment: {
                  kind: 'event-lead',
                  key: 'unrelated-paced-notice',
                  summary: 'Fictional reminder',
                },
                notice: { text: 'Fictional reminder', extraParts: [] },
              });
              expect(receipt.status).toBe('persisted');
              expect(await run()).toMatchObject({ heldBy: 'min-gap', delivered: null });
              expect(read).not.toHaveBeenCalled();
              await quiet();
              now = new Date('2026-11-17T09:01:00Z');
              expect(await run()).toMatchObject({
                delivered: 'thanksgiving-pack',
                suggested: true,
              });
            } else {
              expect(await run()).toMatchObject({ delivered: null });
              await quiet();
              now = start;
              schoolEvents = [{ ...fallBreak, summary: 'Unrelated work review' }];
              expect(await run()).toMatchObject({ delivered: null });
              await quiet();
              complete = false;
              schoolEvents = [fallBreak];
              expect(await run()).toMatchObject({ delivered: null });
              await quiet();
              complete = true;
              const race = await Promise.all([run(), run()]);
              expect(
                race.filter((result) => result.delivered === 'thanksgiving-pack'),
              ).toHaveLength(1);
            }

            expect(await packs()).toEqual([]);
            const messages = await notices();
            expect(messages).toHaveLength(1);
            const [message] = messages;
            const suggestions = await open();
            expect(suggestions).toHaveLength(1);
            const [suggestion] = suggestions;
            if (!message || !suggestion) throw new Error('Missing saved proposal');
            const evidence = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
            if (!paced && evidence)
              writeFileSync(
                join(evidence, `${driver}-thanksgiving-pack-parts.json`),
                JSON.stringify(message.parts),
              );
            expect(suggestion).toMatchObject({
              sourceRef: momentKey,
              status: 'pending',
              conversationId: conversation.id,
            });
            expect(message.parts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'data-card',
                  data: expect.objectContaining({
                    id: momentKey,
                    summary: expect.stringContaining(
                      'Thanksgiving is Nov 26. School break shown on Nov 23, Nov 24, Nov 25, Nov 26, Nov 27.',
                    ),
                    details: [
                      expect.objectContaining({
                        value: expect.stringContaining('Check camp and caregiver availability'),
                      }),
                    ],
                  }),
                }),
                expect.objectContaining({ type: 'suggestion', suggestionId: suggestion.id }),
              ]),
            );
            const rows = await ledger();
            expect(rows).toHaveLength(1);
            const [entry] = rows;
            if (!entry) throw new Error('Missing Pulse ledger entry');
            const elapsedMinutes = (entry.deliveredAt.getTime() - start.getTime()) / 60_000;
            const score = scoreReplayCase(
              {
                id: 'D13-thanksgiving',
                ticks: {
                  proposal: {
                    deliveries: 1,
                    kind: 'thanksgiving-pack',
                    channel: 'stack',
                    earliestMinutes: 0,
                    latestMinutes: (deadline.getTime() - start.getTime()) / 60_000,
                  },
                },
              },
              [
                {
                  name: 'proposal',
                  elapsedMinutes,
                  candidates: 1,
                  selected: entry.kind,
                  reason: null,
                  moments: [
                    {
                      kind: entry.kind,
                      exactSource: entry.momentKey === suggestion.sourceRef,
                      elapsedMinutes,
                      durableCard: true,
                      groundedCard: true,
                      durablePushAcknowledged: entry.pinged,
                    },
                  ],
                  ownerNotices: messages.length,
                  pushSinkCalls: notifyOwner.mock.calls.length,
                  pushAcknowledged: false,
                },
              ],
              {},
            );
            expect(score.findings).toEqual(
              paced ? ['proposal: durable moment outside the delivery window'] : [],
            );
            expect(score.passed).toBe(!paced);
            expect(score.matched).toBe(paced ? 0 : 1);
            expect(notifyOwner).not.toHaveBeenCalled();

            if (!paced) {
              now = new Date('2026-11-16T10:00:00Z');
              expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
              expect((await open()).map(({ id }) => id)).toEqual([suggestion.id]);
              if (store) {
                expect(
                  await new FirestoreSuggestionDecisionRepository(store, agentId).decide(
                    suggestion.id,
                    'dismissed',
                    now,
                  ),
                ).toMatchObject({ ok: true });
              } else {
                expect(await dismissSuggestion(db, suggestion.id, { now })).toBe(true);
              }
              expect(await run()).toMatchObject({ delivered: null, heldBy: 'already-said' });
              expect(await open()).toEqual([]);
              expect((await notices()).map(({ id }) => id)).toEqual([message.id]);
              expect((await ledger()).map(({ id }) => id)).toEqual([entry.id]);
              expect(await packs()).toEqual([]);
            } else {
              const accepted = store
                ? await new FirestoreSuggestionDecisionRepository(store, agentId).decide(
                    suggestion.id,
                    'accepted',
                    now,
                  )
                : await acceptSuggestion(db, suggestion.id, { now });
              expect(accepted).toMatchObject({ ok: true, taskId: expect.any(String) });
              expect(await packs()).toEqual([]);
              // Simulate the approved write using the exact offered arguments.
              const json = /with exactly these arguments: (\{.*\})\. These are planning notes/.exec(
                suggestion.proposedAction,
              )?.[1];
              if (!json) throw new Error('Missing proposed pack arguments');
              const command: unknown = JSON.parse(json);
              const create = () =>
                store
                  ? new FirestoreSituationPackMutationRepository(store, agentId).command(command)
                  : commandSituationPack(db, agentId, command);
              const created = await create();
              expect(created.ok).toBe(true);
              expect(await create()).toEqual(created);
              expect(await packs()).toEqual([
                expect.objectContaining({
                  title: 'Thanksgiving-week plan (2026)',
                  data: {
                    decisions: [],
                    items: [
                      expect.objectContaining({
                        title: 'Holiday and school-break dates',
                        lane: 'plan',
                        source: null,
                      }),
                      expect.objectContaining({
                        title: 'Review school-break coverage',
                        lane: 'plan',
                        source: null,
                      }),
                    ],
                  },
                }),
              ]);
            }
          } finally {
            if (store) await disposeStore(store);
          }
        }
      } finally {
        await sql?.close();
      }
    },
    90_000,
  );
});
