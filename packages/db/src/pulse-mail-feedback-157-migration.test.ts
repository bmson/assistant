import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type LeaveTripRecord, leaveTripAddressHash } from '@assistant/persistence';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';
import { createPostgresLeaveTripRepository } from './leave-trips.js';
import { createPostgresPulseMailFeedbackRepository } from './pulse-mail-feedback-repository.js';
import * as schema from './schema.js';

const directory = fileURLToPath(new URL('../drizzle/', import.meta.url));

it('adds private feedback to populated schema 156 without backfilling or changing existing rows', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-e4-156-157-'));
  try {
    const journal = JSON.parse(await readFile(join(directory, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const entries = journal.entries.slice(0, 157);
    expect(entries.at(-1)?.tag).toBe('0156_leave_trips');
    const nextMigration = journal.entries[157];
    expect(nextMigration?.tag).toBe('0157_pulse_mail_feedback');
    if (!nextMigration) throw new Error('Missing feedback migration');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(directory, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );
    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        const task = randomUUID();
        const call = randomUUID();
        const db = drizzle(sql, { schema });
        const tripRepo = createPostgresLeaveTripRepository(db);
        const ledger = () => sql<{ hash: string; createdAt: string }[]>`
          SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id`;
        const previous = [...(await ledger())];
        expect(previous).toHaveLength(157);
        expect(previous.at(-1)).toEqual({
          hash: 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f',
          createdAt: '1795763903698',
        });
        await sql`insert into agents (id,name,email,workspace_prefix)
        values (${owner},'Synthetic owner','owner@example.test','fixture')`;
        const initialTrip = await tripRepo.read(owner);
        expect(initialTrip).toEqual({ generation: null, record: null });
        expect(await db.select().from(schema.leaveTrips)).toEqual([]);
        const evidence = process.env.ASSISTANT_MEMORY_WITNESS_PROOF_DIR;
        if (evidence) {
          await writeFile(
            join(evidence, 'schema-156-fresh.json'),
            `${JSON.stringify({ ledgerRows: previous.length, last: previous.at(-1), trip: initialTrip }, null, 2)}\n`,
            { mode: 0o600 },
          );
        }
        await sql`insert into conversations (id,agent_id,channel,trust)
        values (${conversation},${owner},'chat','owner')`;
        await sql`insert into messages (id,conversation_id,role,origin,text,parts)
        values (${message},${conversation},'assistant','assistant','Synthetic alert',
          '[{"type":"data-card","data":{"kind":"proactive-alert","category":"email","id":"mail-action:gmail:fixture","pulseMailSource":"gmail:fixture"}}]'::jsonb)`;
        await sql`insert into notification_prefs (agent_id,quiet_start_min,quiet_end_min,ambient_daily_cap)
        values (${owner},1320,420,3)`;
        const cancelledTrip: LeaveTripRecord = {
          agentId: owner,
          revision: randomUUID(),
          status: 'cancelled',
          nextWakeAt: null,
          leaveBy: null,
          durationSeconds: null,
          trafficCheckedAt: null,
          outcome: null,
          plan: {
            grantId: randomUUID(),
            connectionId: randomUUID(),
            subject: 'fixture-subject',
            selectionRevision: randomUUID(),
            approvedAt: '2037-05-01T12:00:00.000Z',
            origin: { id: randomUUID(), revision: randomUUID() },
            destination: { id: randomUUID(), revision: randomUUID() },
            destinationAddressHash: leaveTripAddressHash('123 Example Way'),
            departureZone: 'UTC',
            destinationZone: 'UTC',
            occurrence: {
              calendarId: 'fixture-calendar',
              eventId: 'fixture-event',
              title: 'Synthetic workshop',
              start: '2037-05-02T19:00:00.000Z',
              end: '2037-05-02T20:00:00.000Z',
              originalStart: null,
              uid: null,
              location: 'Fixture venue',
              venueZone: 'UTC',
            },
          },
        };
        await db.insert(schema.leaveTrips).values({
          agentId: owner,
          revision: cancelledTrip.revision,
          record: cancelledTrip,
        });
        expect(await tripRepo.read(owner)).toEqual({ generation: null, record: cancelledTrip });
        await sql`insert into tasks (id,agent_id,conversation_id,type,status)
        values (${task},${owner},${conversation},'chat_turn','waiting_approval')`;
        await sql`insert into tool_calls (id,task_id,step,tool_name,risk)
        values (${call},${task},0,'fixture.send','approval')`;
        await sql`insert into approvals (task_id,tool_call_id,short_code,summary,expires_at)
        values (${task},${call},'A157','Synthetic pending approval','2037-05-02T19:00:00Z')`;
        const snapshot = () => sql`select
        (select to_jsonb(m) from messages m where m.id=${message}) as message,
        (select to_jsonb(p) from notification_prefs p where p.agent_id=${owner}) as settings,
        (select to_jsonb(t) from leave_trips t where t.agent_id=${owner}) as trip,
        (select to_jsonb(a) from approvals a where a.task_id=${task}) as approval`;
        const before = await snapshot();
        expect(await sql`select to_regclass('public.pulse_mail_feedback') as table_name`).toEqual([
          { table_name: null },
        ]);
        await symlink(
          join(directory, `${nextMigration.tag}.sql`),
          join(prefix, `${nextMigration.tag}.sql`),
        );
        await writeFile(
          join(prefix, 'meta/_journal.json'),
          JSON.stringify({
            ...journal,
            entries: [...entries, nextMigration],
          }),
        );
        await migrate(db, { migrationsFolder: prefix });
        const upgraded = [...(await ledger())];
        expect(upgraded).toEqual([
          ...previous,
          {
            hash: 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e',
            createdAt: '1795768399035',
          },
        ]);
        expect(await sql`select * from pulse_mail_feedback`).toEqual([]);
        expect(await snapshot()).toEqual(before);
        const delivery = { agentId: owner, conversationId: conversation, messageId: message };
        const choice = { reason: 'already_knew', operationId: randomUUID() } as const;
        const feedback = createPostgresPulseMailFeedbackRepository(db);
        expect(await feedback.feedback(delivery)).toEqual({ feedback: null });
        const receipt = await feedback.feedback(delivery, choice);
        expect(receipt).toEqual({ feedback: { ...choice, savedAt: expect.any(Date) } });
        await migrate(db, { migrationsFolder: prefix });
        expect(await ledger()).toEqual(upgraded);
        expect(await feedback.feedback(delivery)).toEqual(receipt);
        expect(await tripRepo.read(owner)).toEqual({ generation: null, record: cancelledTrip });
        expect(await sql`select reason, operation_id from pulse_mail_feedback`).toEqual([
          { reason: choice.reason, operation_id: choice.operationId },
        ]);
        expect(await snapshot()).toEqual(before);
        await sql`delete from messages where id=${message}`;
        expect(await sql`select * from pulse_mail_feedback`).toEqual([]);
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 60_000);
