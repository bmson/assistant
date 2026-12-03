import { randomUUID } from 'node:crypto';
import { runBriefing } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresExecutionPersistence,
  createPostgresFamilyOccasionWriter,
  createPostgresScheduleRepository,
  type Db,
  messages,
  occasions,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreProfileOccasionCommandRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { DAILY_BRIEFING, type Records, shippingLeadRevision } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const timeZone = 'America/Los_Angeles';
const taskTemplate = { type: 'scheduled', job: 'briefing.compose' };
const space = { provider: 'synthetic', model: 'birthday', revision: '1', dimensions: 1536 };

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves scheduled birthday cards once and fences stale sources on ${driver}`,
    async () => {
      let now = new Date('2030-11-30T15:45:00Z');
      const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = isolated ? null : emulatorStore(() => now);
      const db = isolated?.db ?? (undefined as unknown as Db);
      const agentId = isolated ? await assertPostgresInstallationOwner(db) : randomUUID();
      try {
        if (store) {
          await store.doc('agents', agentId).set({
            id: agentId,
            name: 'Synthetic owner',
            email: 'owner@example.invalid',
            timezone: timeZone,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
          await db.update(schedules).set({ enabled: false });
        }
        const repo = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        if (store)
          await repo.ensure({
            agentId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: now,
            taskTemplate,
          });
        const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
        if (!schedule) throw new Error('Daily briefing missing from fixture');
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, space)
          : createPostgresExecutionPersistence(db);
        const seed = async (
          name: string,
          month: number,
          day: number,
          shippingLeadDays: number | null,
        ) => {
          const contact = { id: randomUUID(), name, trust: 'known', relationship: 'cousin' };
          const row = {
            id: randomUUID(),
            agentId,
            contactId: contact.id,
            kind: 'birthday',
            month,
            day,
            shippingLeadDays,
            ownerConfirmed: true,
            quarantined: false,
            deceased: false,
            originTrust: 'owner',
            year: null,
            recurrence: 'annual',
            label: '',
            notes: '',
            leadDays: 0,
            source: 'profile',
            createdAt: now,
            updatedAt: now,
          };
          if (store) {
            await store.doc('contacts', contact.id).set(contact);
            await store.doc('occasions', row.id).set(row);
          } else {
            await db.insert(contacts).values(contact);
            await db.insert(occasions).values(row);
          }
          return row;
        };
        const update = async (id: string, fields: Partial<Records['occasions']>) => {
          if (store) await store.doc('occasions', id).update(fields);
          else await db.update(occasions).set(fields).where(eq(occasions.id, id));
        };
        const read = async (id: string) =>
          store
            ? decodeRecord<Records['messages']>((await store.doc('messages', id).get()).data())
            : (await db.select().from(messages).where(eq(messages.id, id)))[0];
        if (!store)
          await db
            .update(schedules)
            .set({ enabled: true, nextRunAt: now, lastRunAt: null })
            .where(eq(schedules.id, schedule.id));
        const fire = async (at: string) => {
          now = new Date(at);
          const [occurrence] = await runScheduleBatch(repo, timeZone, { now });
          if (!occurrence || occurrence.schedule !== DAILY_BRIEFING)
            throw new Error('Daily briefing did not fire');
          const task = await persistence.executionContext.getTask(agentId, occurrence.taskId);
          if (!task) throw new Error('Scheduled task did not persist');
          return task;
        };
        const notifyOwner = vi.fn(async () => undefined);
        const brief = async (
          task: Awaited<ReturnType<typeof fire>>,
          afterInputs?: () => Promise<void>,
        ) => {
          const router = {
            async object() {
              await afterInputs?.();
              return { ok: true, modelId: 'synthetic', object: { lead: 'Your morning briefing' } };
            },
          } as unknown as Parameters<typeof runBriefing>[0]['router'];
          return runBriefing(
            { db, persistence, router, notifyOwner },
            {
              agentId,
              now,
              taskId: task.id,
              trigger: task.trigger,
            },
          );
        };
        const item = async (
          result: Awaited<ReturnType<typeof brief>>,
          title: string,
          detail: string,
        ) => {
          const outcome = result.outcome;
          expect(outcome?.kind).toBe('delivered');
          if (outcome?.kind !== 'delivered') throw new Error('No saved briefing receipt');
          const message = await read(outcome.messageId);
          expect(message?.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  kind: 'briefing',
                  sections: expect.arrayContaining([
                    expect.objectContaining({
                      title: 'People and important dates',
                      items: expect.arrayContaining([expect.objectContaining({ title, detail })]),
                    }),
                  ]),
                }),
              }),
            ]),
          );
          return { id: outcome.messageId, title, detail };
        };

        const decemberBirthday = await seed('Casey Fixture', 12, 15, null);
        const writer = store
          ? new FirestoreProfileOccasionCommandRepository(store, agentId)
          : createPostgresFamilyOccasionWriter(db, agentId);
        const reopenBirthday = async () =>
          store
            ? decodeRecord<Records['occasions']>(
                (await store.doc('occasions', decemberBirthday.id).get()).data(),
              )
            : (await db.select().from(occasions).where(eq(occasions.id, decemberBirthday.id)))[0];
        const beforeLead = await reopenBirthday();
        if (!beforeLead) throw new Error('Confirmed birthday is missing');
        expect(
          await writer.confirmFamilyOccasion({
            kind: 'birthday',
            contactId: decemberBirthday.contactId,
            occasionId: decemberBirthday.id,
            expected: shippingLeadRevision(beforeLead),
            shippingLeadDays: 14,
          }),
        ).toMatchObject({ id: decemberBirthday.id, shippingLeadDays: 14, leadDays: 0 });
        expect(await reopenBirthday()).toMatchObject({
          id: decemberBirthday.id,
          shippingLeadDays: 14,
          leadDays: 0,
        });
        await seed('Morgan Fixture', 12, 16, null);
        const changed = await seed('Taylor Fixture', 12, 22, 14);
        const withdrawn = await seed('Riley Fixture', 12, 24, 14);
        const deceased = await seed('Robin Fixture', 12, 24, 14);
        const disputed = await seed('Drew Fixture', 12, 24, 14);
        const redated = await seed('Avery Fixture', 12, 24, 14);
        await seed('Jamie Fixture', 1, 10, 14);
        const detail =
          'If you’re sending a gift, aim to ship today based on your saved shipping lead.';

        expect((await brief(await fire('2030-12-01T07:59:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });
        const first = await fire('2030-12-01T15:45:00Z');
        const duplicate = (
          await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: first.trigger,
          })
        ).task;
        const results = await Promise.all([brief(first), brief(duplicate)]);
        expect(results.filter(({ delivered }) => delivered)).toHaveLength(1);
        expect(results.filter(({ outcome }) => outcome?.kind === 'quiet')).toHaveLength(1);
        const winner = results[0]?.delivered ? first : duplicate;
        const shipped = await item(
          await brief(winner),
          'Ship by December 1 · Casey Fixture’s birthday',
          detail,
        );

        expect(
          (
            await brief(await fire('2030-12-08T15:45:00Z'), () =>
              update(changed.id, { shippingLeadDays: 13 }),
            )
          ).outcome,
        ).toEqual({ kind: 'quiet' });
        const moved = await item(
          await brief(await fire('2030-12-09T15:45:00Z')),
          'Ship by December 9 · Taylor Fixture’s birthday',
          detail,
        );
        expect(
          (
            await brief(await fire('2030-12-10T15:45:00Z'), async () => {
              await update(withdrawn.id, { quarantined: true });
              await update(deceased.id, { deceased: true });
              await update(redated.id, { day: 25 });
              const conflicting = { ...disputed, day: 28, id: randomUUID() };
              if (store) await store.doc('occasions', conflicting.id).set(conflicting);
              else await db.insert(occasions).values(conflicting);
            })
          ).outcome,
        ).toEqual({ kind: 'quiet' });
        const rescheduled = await item(
          await brief(await fire('2030-12-11T15:45:00Z')),
          'Ship by December 11 · Avery Fixture’s birthday',
          detail,
        );
        const wish = await item(
          await brief(await fire('2030-12-16T15:45:00Z')),
          'Morgan Fixture’s birthday',
          'Wish them a happy birthday today.',
        );
        const rollover = await item(
          await brief(await fire('2030-12-27T15:45:00Z')),
          'Ship by December 27 · Jamie Fixture’s birthday',
          detail,
        );
        console.log(
          'D6_SAVED_CARDS',
          JSON.stringify({ driver, shipped, moved, rescheduled, wish, rollover }),
        );
      } finally {
        if (store) await disposeStore(store);
        await isolated?.close();
      }
    },
    90_000,
  );
}
