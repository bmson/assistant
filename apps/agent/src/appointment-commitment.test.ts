import { randomUUID } from 'node:crypto';
import {
  correctOwnerCommitment,
  listClosedCommitmentOverview,
  listCommitmentOverview,
} from '@assistant/application/commitments';
import { loadConfig } from '@assistant/config';
import { getAgent } from '@assistant/core/chat';
import {
  commitments,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  emailBookingOccurrences,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreCommitmentMutationRepository,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
} from '@assistant/firestore';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const CLINIC = 'appointments@example.test';
const OTHER_SENDER = 'other-clinic@example.test';
const RECEIVED = new Date('2026-11-18T23:00:00Z');
const START = '2026-11-26T19:00:00Z';
const OTHER_START = '2026-11-26T20:00:00Z';
const SPACE = { provider: 'synthetic', model: 'c3-replay', dimensions: 1536, revision: '1' };

async function fixture(driver: 'postgres' | 'firestore') {
  const local = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
  const syntheticId = randomUUID();
  const owner = local
    ? await getAgent(local.db)
    : {
        id: syntheticId,
        name: 'Synthetic Owner',
        email: `owner-${syntheticId}@example.test`,
        timezone: 'America/Los_Angeles',
        workspacePrefix: `synthetic/${syntheticId}`,
      };
  const agentId = owner.id;
  const store = driver === 'firestore' ? emulatorStore(() => RECEIVED) : null;
  if (store) await store.doc('agents', agentId).set(encodeRecord(owner));
  const persistence = local
    ? {
        ...createPostgresExecutionPersistence(local.db),
        emailSync: createPostgresEmailSyncRepository(local.db, agentId),
      }
    : store && createFirestoreExecutionPersistence(store, agentId, SPACE);
  if (!persistence) throw new Error('Missing test persistence');
  const msgs = new Map<
    string,
    { body: string; sender: string; thread: string; receivedAt: Date }
  >();
  const deps = {
    persistence,
    config: {
      ...loadConfig(),
      EMAIL_INGEST_MODE: 'direct',
      GMAIL_SYNC_ENABLED: 'true',
      ASSISTANT_MODULES: ['google'],
    },
    durableEmailObservers: [
      {
        identity: { key: 'google.direct-email-routing', version: 1, workClass: 'idempotent_db' },
      },
    ],
    googleClient: {
      configured: () => true,
      api: async (path: string) => {
        const id = /\/messages\/([^?]+)\?/.exec(path)?.[1];
        const item = id && msgs.get(id);
        if (!item) throw new Error('Unexpected fixture message');
        return {
          id,
          threadId: item.thread,
          internalDate: String(item.receivedAt.getTime()),
          labelIds: ['INBOX'],
          payload: {
            headers: [
              { name: 'From', value: item.sender },
              { name: 'Subject', value: 'Appointment update' },
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=example.test',
              },
            ],
            mimeType: 'text/plain',
            body: { data: Buffer.from(item.body).toString('base64url') },
          },
        };
      },
    },
    router: {
      object: vi.fn(async () => ({
        ok: true,
        object: {
          category: 'appointment',
          actionable: false,
          importance: 3,
          dates: [],
          reason: 'Synthetic appointment',
        },
      })),
    },
    notifyOwner: async () => {
      throw new Error('Unexpected notification');
    },
    operationalReady: async () => true,
  } as unknown as EmailSyncDeps;
  const known = new Map([
    [CLINIC, 'known'],
    [OTHER_SENDER, 'known'],
  ] as const);
  const replay = (id: string) => processMessage(deps, agentId, owner.email, known, id);
  const ingest = async (
    body: string,
    seconds: number,
    sender = CLINIC,
    thread = 'clinic-thread',
  ) => {
    const id = randomUUID();
    msgs.set(id, {
      body,
      sender,
      thread,
      receivedAt: new Date(RECEIVED.getTime() + 1_000 * seconds),
    });
    await replay(id);
    const row = await persistence.emailSync?.ingestRecord(`gmail:${id}`);
    expect(row).toMatchObject({ agentId, pipelineStage: 'message_persisted' });
    return { id, row };
  };
  const ingestWithoutOwner = async (body: string) => {
    const id = randomUUID();
    msgs.set(id, {
      body,
      sender: CLINIC,
      thread: 'clinic-thread',
      receivedAt: new Date(RECEIVED.getTime() + 1_000),
    });
    return processMessage(deps, '', owner.email, known, id);
  };
  if (local) {
    return {
      ingest,
      ingestWithoutOwner,
      replay,
      open: () => listCommitmentOverview(local.db),
      closed: () => listClosedCommitmentOverview(local.db),
      get: async (id: string) =>
        (await local.db.select().from(commitments).where(eq(commitments.id, id)))[0],
      rename: (id: string, title: string) => correctOwnerCommitment(local.db, id, { title }),
      booking: async (id: string) =>
        (
          await local.db
            .select()
            .from(emailBookingOccurrences)
            .where(eq(emailBookingOccurrences.id, id))
        )[0],
      close: local.close,
    };
  }
  if (!store) throw new Error('Missing Firestore test store');
  return {
    ingest,
    ingestWithoutOwner,
    replay,
    open: () => getFirestoreCommitmentOverview(store, agentId, RECEIVED),
    closed: () => getFirestoreClosedCommitmentOverview(store, agentId),
    get: async (id: string) => (await store.doc('commitments', id).get()).data(),
    rename: (id: string, title: string) =>
      new FirestoreCommitmentMutationRepository(store, agentId).correct(id, {
        title,
        details: '',
        nextAction: '',
      }),
    booking: async (id: string) => (await store.doc('emailBookingOccurrences', id).get()).data(),
    close: () => disposeStore(store),
  };
}

describe('appointment cancellation from normal direct mail intake', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `retires only the matching commitment after a fresh overview read on ${driver}`,
      async () => {
        const home = await fixture(driver);
        const otherOwner = await fixture(driver);
        try {
          const original = await home.ingest(`Appointment RX-314 is confirmed for ${START}.`, 0);
          await home.ingest(`Appointment RX-315 is confirmed for ${START}.`, 0);
          const open = await home.open();
          const target = open.find((row) => row.title === 'Appointment RX-314');
          const control = open.find((row) => row.title === 'Appointment RX-315');
          if (!target || !control) throw new Error('Expected both original reminders');
          expect(await home.booking(target.id)).toMatchObject({
            lifecycle: 'confirmed',
            sourceChannelMessageId: `gmail:${original.id}`,
            version: 1,
          });
          expect(target).toMatchObject({ status: 'open', nextAction: 'Attend the appointment.' });
          expect(await home.get(target.id)).toMatchObject({
            sourceMessageId: original.row?.admittedSourceId,
            resolution: null,
          });

          await otherOwner.ingest(`Appointment RX-314 is cancelled for ${START}.`, 1);
          expect(await otherOwner.closed()).toEqual([]);
          expect((await home.open()).map(({ id }) => id)).toContain(target.id);

          for (const [body, sender, thread] of [
            [`Appointment RX-314 is cancelled for ${OTHER_START}.`, CLINIC, 'clinic-thread'],
            [`Appointment RX-314 is cancelled for ${START}.`, OTHER_SENDER, 'clinic-thread'],
            [`Appointment RX-314 is cancelled for ${START}.`, CLINIC, 'unrelated-thread'],
            [`> Appointment RX-314 is cancelled for ${START}.`, CLINIC, 'clinic-thread'],
          ] as const) {
            await home.ingest(body, 2, sender, thread);
            expect((await home.open()).map(({ id }) => id)).toContain(target.id);
            expect(await home.closed()).toEqual([]);
          }

          const cancellation = await home.ingest(
            `Appointment RX-314 is cancelled for ${START}.`,
            3,
          );
          expect(cancellation.row?.admittedSourceId).toEqual(expect.any(String));
          await home.replay(cancellation.id);
          expect(await home.booking(target.id)).toMatchObject({
            lifecycle: 'cancelled',
            sourceChannelMessageId: `gmail:${cancellation.id}`,
            version: 2,
          });
          expect((await home.open()).map(({ id }) => id)).toEqual([control.id]);
          expect(await home.closed()).toMatchObject([{ id: target.id, status: 'resolved' }]);
          expect(await home.get(target.id)).toMatchObject({
            id: target.id,
            sourceMessageId: original.row?.admittedSourceId,
            status: 'resolved',
            resolution: `Appointment cancelled. Evidence: gmail:${cancellation.id}`,
          });
        } finally {
          await Promise.all([home.close(), otherOwner.close()]);
        }
      },
      90_000,
    );

    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reschedules only the linked specialist appointment on ${driver}`,
      async () => {
        const home = await fixture(driver);
        try {
          const otherOwner = await fixture(driver);
          try {
            await home.ingest('Appointment RX-314 is confirmed for 2026-12-03T17:00:00Z.', 0);
            await home.ingest(
              'Appointment CAMP-22 is confirmed for 2026-12-03T16:45:00Z.',
              0,
              OTHER_SENDER,
              'camp-thread',
            );
            const before = await home.open();
            const original = before.find((row) => row.title === 'Appointment RX-314');
            const camp = before.find((row) => row.title === 'Appointment CAMP-22');
            if (!original || !camp) throw new Error('Missing original reminders');
            expect(await home.rename(camp.id, 'Camp drop-off')).toBeTruthy();

            const notice =
              'We’ve moved your appointment from Thursday, December 3 at 9:00 a.m. to Friday, December 4 at 11:00 a.m. Both times are Pacific. Your booking reference is RX-314.';
            const openOriginal = async () => {
              const rows = await home.open();
              expect(rows).toHaveLength(2);
              expect(rows).toContainEqual(
                expect.objectContaining({ id: original.id, status: 'open' }),
              );
              expect(rows).toContainEqual(
                expect.objectContaining({ id: camp.id, title: 'Camp drop-off', status: 'open' }),
              );
              expect(await home.closed()).toEqual([]);
            };
            await expect(home.ingestWithoutOwner(notice)).rejects.toThrow();
            await otherOwner.ingest(notice, 1);
            expect(await otherOwner.open()).toEqual([]);
            expect(await otherOwner.closed()).toEqual([]);
            await openOriginal();

            for (const [body, sender, thread] of [
              [notice, CLINIC, 'other-thread'],
              [notice, CLINIC, ''],
              [notice, OTHER_SENDER, 'clinic-thread'],
              [notice.replace('RX-314', 'RX-999'), CLINIC, 'clinic-thread'],
              [notice.replace('at 9:00 a.m.', 'at 8:30 a.m.'), CLINIC, 'clinic-thread'],
              [notice.replace(' at 9:00 a.m.', ''), CLINIC, 'clinic-thread'],
              [notice.replace('Both times are Pacific. ', ''), CLINIC, 'clinic-thread'],
              [notice.replace('Pacific', 'CST'), CLINIC, 'clinic-thread'],
              [notice.replace('Pacific', 'Eastern'), CLINIC, 'clinic-thread'],
              [notice.replace(' at 11:00 a.m.', ''), CLINIC, 'clinic-thread'],
              [
                notice.replace('Friday, December 4 at 11:00 a.m.', 'March 14, 2027 at 2:30 a.m.'),
                CLINIC,
                'clinic-thread',
              ],
              [notice.replace('We’ve moved', 'Could we move'), CLINIC, 'clinic-thread'],
              [`> ${notice}`, CLINIC, 'clinic-thread'],
              [
                `${notice}
${notice.replace('11:00 a.m.', '10:00 a.m.')}`,
                CLINIC,
                'clinic-thread',
              ],
            ] as const) {
              await home.ingest(body, 2, sender, thread);
              await openOriginal();
            }

            const applied = await home.ingest(notice, 3);
            await home.replay(applied.id);
            await home.ingest(notice, 4);
            await home.ingest(notice.replace('11:00 a.m.', '10:00 a.m.'), 5);
            await home.ingest(
              'We moved your appointment from December 4 at 11 AM to December 7 at 8 AM. Both times are Pacific. Booking reference: RX-314.',
              2,
            );
            const after = await home.open();
            expect(after).toHaveLength(2);
            const replacement = after.find((row) => row.title === 'Appointment RX-314');
            if (!replacement) throw new Error('Missing replacement reminder');
            expect(replacement.id).not.toBe(original.id);
            expect(replacement).toMatchObject({
              dueAt: new Date('2026-12-04T19:00:00Z'),
              status: 'open',
              appointment: true,
            });
            expect(after).toContainEqual(
              expect.objectContaining({ id: camp.id, title: 'Camp drop-off', dueAt: camp.dueAt }),
            );
            expect(await home.closed()).toMatchObject([
              { id: original.id, status: 'resolved', dueAt: original.dueAt, rescheduled: true },
            ]);
            expect(await home.get(original.id)).toMatchObject({
              status: 'resolved',
              resolution: `Appointment rescheduled. Evidence: gmail:${applied.id}`,
            });
            expect(await home.get(replacement.id)).toMatchObject({
              sourceMessageId: applied.row?.admittedSourceId,
            });
            expect(await home.booking(original.id)).toMatchObject({
              lifecycle: 'rescheduled',
              sourceChannelMessageId: `gmail:${applied.id}`,
              dates: [{ commitmentId: replacement.id }],
              version: 2,
            });

            const second = await home.ingest(
              'Your appointment is now on December 7, 2026 at 2:30 PM instead of December 4, 2026 at 11 AM. Booking reference: RX-314.\nTime zone: Pacific Time.',
              6,
            );
            expect(await home.open()).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ id: camp.id }),
                expect.objectContaining({
                  title: 'Appointment RX-314',
                  dueAt: new Date('2026-12-07T22:30:00Z'),
                }),
              ]),
            );
            expect(await home.open()).toHaveLength(2);
            expect(await home.get(replacement.id)).toMatchObject({
              status: 'resolved',
              resolution: `Appointment rescheduled. Evidence: gmail:${second.id}`,
            });
          } finally {
            await otherOwner.close();
          }
        } finally {
          await home.close();
        }
      },
      90_000,
    );
  }
});
