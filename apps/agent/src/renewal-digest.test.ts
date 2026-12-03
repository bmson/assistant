import { randomUUID } from 'node:crypto';
import {
  agents,
  createPostgresApplicationChatPersistence,
  createPostgresPulseAdmissionRepository,
} from '@assistant/db';
import {
  FirestoreApplicationChatPersistence,
  FirestorePulseRepository,
} from '@assistant/firestore';
import type { ApplicationChatPersistence, PulseRepository, Signal } from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import {
  type RenewalDigestReads,
  recheckRenewals,
  runRenewalDigest,
} from '../../../packages/core/src/proactive/renewal-digest.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const now = new Date('2026-11-02T07:59:00Z');
const timeZone = 'America/Los_Angeles';
const providerMessageId = 'synthetic-message-verified';
const sourceLink = `https://mail.google.com/mail/u/0/#all/${providerMessageId}`;

function fixture(agentId: string, renewalDate = '2026-11-30') {
  return {
    kind: 'renewal',
    id: 'renewal-fact',
    agentId,
    issuer: 'Northstar Storage',
    subscriptionReference: 'Cloud plan A',
    renewalDate,
    sourceRefs: [{ kind: 'email', id: 'admitted-renewal-message' }],
    at: `${renewalDate}T00:00:00.000Z`,
    validFrom: '2026-11-01T07:00:00.000Z',
    validTo: null,
    supersededBy: null,
  };
}

describe('in-app renewal digest', () => {
  it('uses owner-local date keys, ignores other kinds, and stops before reading denied mail', async () => {
    const owner = { agentId: randomUUID(), timeZone };
    let allowed = false;
    let dates: string[] = [];
    const reads: RenewalDigestReads = {
      mayReadMail: async () => allowed,
      signals: {
        list: async ({ kind, from, to, asOf }) => {
          expect(kind).toBe('renewal');
          dates = [from.toISOString(), to.toISOString(), asOf.toISOString()];
          return [
            fixture(owner.agentId, '2026-10-31'),
            { ...fixture(owner.agentId, '2026-11-01'), kind: 'payment' },
            fixture(owner.agentId, '2026-11-01'),
            fixture(owner.agentId, '2026-12-01'),
            fixture(owner.agentId, '2026-12-02'),
            { ...fixture(owner.agentId), sourceRefs: [] },
            fixture('other-owner'),
          ] as Signal[];
        },
      },
      source: async () => null,
    };
    const admission = {
      observationFence: async () => null,
      admitNotice: async () => {
        throw new Error('Missing sources cannot be admitted');
      },
    };
    expect(await runRenewalDigest(reads, admission, owner, now)).toEqual({
      status: 'permission-revoked',
    });
    expect(dates).toEqual([]);
    allowed = true;
    expect(await runRenewalDigest(reads, admission, owner, now)).toEqual({
      status: 'processed',
      outcomes: [{ status: 'missing-source' }, { status: 'missing-source' }],
    });
    expect(dates).toEqual([
      '2026-11-01T00:00:00.000Z',
      '2026-12-02T00:00:00.000Z',
      now.toISOString(),
    ]);
  });

  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `rechecks, commits once and reads the owner chat on ${driver}`,
      async () => {
        const agentId = randomUUID();
        const owner = { agentId, timeZone };
        const seedOwner = {
          id: agentId,
          name: 'Renewal fixture owner',
          email: `${agentId}@example.test`,
          workspacePrefix: `renewals/${agentId}`,
          timezone: timeZone,
        };
        const fact = fixture(agentId);
        const withdrawn = {
          ...fixture(agentId, '2026-12-12'),
          id: 'withdrawn-fact',
          sourceRefs: [{ kind: 'email', id: 'withdrawn-mail' }],
        };
        const remaining = {
          ...fixture(agentId, '2026-12-15'),
          id: 'remaining-fact',
          sourceRefs: [{ kind: 'email', id: 'remaining-mail' }],
        };
        let allowed = true;
        let rows: unknown[] = [fact];
        let resolvedMessage = providerMessageId;
        const reads: RenewalDigestReads = {
          mayReadMail: async () => allowed,
          signals: { list: async () => rows as Signal[] },
          source: async (requestedOwner, id) => {
            if (requestedOwner !== agentId) return null;
            const candidate = [fact, withdrawn, remaining].find(
              ({ sourceRefs }) => sourceRefs[0]?.id === id,
            );
            if (!candidate) return null;
            return {
              agentId,
              id,
              issuer: candidate.issuer,
              providerMessageId: candidate === fact ? resolvedMessage : id,
            };
          },
        };
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
        const store = driver === 'firestore' ? emulatorStore(() => now) : null;
        let admission: Pick<PulseRepository, 'observationFence' | 'admitNotice'>;
        let freshChat: () => ApplicationChatPersistence;
        try {
          if (sql) {
            await sql.db.insert(agents).values(seedOwner);
            admission = createPostgresPulseAdmissionRepository(
              sql.db,
              (_tx, currentOwner, fence, at) => recheckRenewals(reads, currentOwner, fence, at),
            );
            freshChat = () => createPostgresApplicationChatPersistence(sql.db);
          } else if (store) {
            await store.doc('agents', agentId).set(seedOwner);
            admission = new FirestorePulseRepository(store, (_tx, currentOwner, fence, at) =>
              recheckRenewals(reads, currentOwner, fence, at),
            );
            freshChat = () => new FirestoreApplicationChatPersistence(store, agentId);
          } else {
            throw new Error('Missing fixture store');
          }

          function run(beforeAdmission?: () => void, at = now) {
            return runRenewalDigest(
              reads,
              {
                observationFence: admission.observationFence.bind(admission),
                admitNotice: (input) => {
                  beforeAdmission?.();
                  return admission.admitNotice(input);
                },
              },
              owner,
              at,
            );
          }
          async function assertQuiet() {
            const chats = await freshChat().listConversations(agentId, { archived: false });
            expect(chats.conversations).toEqual([]);
          }

          expect(
            await run(() => {
              allowed = false;
            }),
          ).toEqual({
            status: 'processed',
            outcomes: [{ status: 'permission-revoked' }],
          });
          await assertQuiet();
          allowed = true;
          expect(
            await run(() => {
              rows = [{ ...fact, validTo: now.toISOString(), supersededBy: 'another-fact' }];
            }),
          ).toEqual({ status: 'processed', outcomes: [{ status: 'stale-source' }] });
          await assertQuiet();
          expect(rows).toEqual([
            { ...fact, validTo: now.toISOString(), supersededBy: 'another-fact' },
          ]);
          rows = [
            fact,
            { ...fact, id: 'conflicting-revision', newAmountMinor: 999, currency: 'USD' },
          ];
          expect(await run()).toEqual({
            status: 'processed',
            outcomes: [{ status: 'conflicting-facts' }],
          });
          await assertQuiet();
          rows = [fact];
          expect(
            await run(() => {
              resolvedMessage = 'other-source';
            }),
          ).toEqual({
            status: 'processed',
            outcomes: [{ status: 'stale-source' }],
          });
          await assertQuiet();
          resolvedMessage = providerMessageId;
          rows = [fact, fact, { ...fact, kind: 'marketing' }];
          const outcomes = (await Promise.all([run(), run(), run()])).flatMap((result) =>
            result.status === 'processed' ? result.outcomes : [],
          );
          expect(outcomes.map(({ status }) => status).sort()).toEqual([
            'already-said',
            'already-said',
            'persisted',
          ]);
          expect(await run()).toEqual({
            status: 'processed',
            outcomes: [{ status: 'already-said' }],
          });
          const persisted = outcomes.find((outcome) => outcome.status === 'persisted');
          if (persisted?.status !== 'persisted') throw new Error('No renewal was saved');
          expect(persisted.suggestionCreated).toBe(false);
          const chat = freshChat();
          const page = await chat.listMessages(agentId, persisted.conversationId);
          expect(page?.messages).toMatchObject([
            {
              id: persisted.messageId,
              text: `**Monthly renewals**\n\n---\n\n**Upcoming renewal**\n\nNorthstar Storage says Cloud plan A renews on November 30, 2026.\n\n[Open renewal email](${sourceLink})`,
            },
          ]);
          expect(await chat.listMessages(randomUUID(), persisted.conversationId)).toBeNull();
          rows = [withdrawn, remaining];
          const partial = await run(() => {
            rows = [remaining];
          }, new Date('2026-12-01T18:00:00Z'));
          expect(partial).toMatchObject({
            status: 'processed',
            outcomes: [{ status: 'persisted' }],
          });
          if (partial.status !== 'processed') throw new Error('Missing December digest');
          const [december] = partial.outcomes;
          if (december?.status !== 'persisted') throw new Error('Missing December message');
          const [reopened] =
            (await freshChat().listMessagesByIds(agentId, december.conversationId, [
              december.messageId,
            ])) ?? [];
          expect(reopened?.text).toContain('December 15, 2026.');
          expect(reopened?.text).toContain('/#all/remaining-mail');
          expect(reopened?.text).not.toContain('withdrawn-mail');
        } finally {
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      30_000,
    );
  }
});
