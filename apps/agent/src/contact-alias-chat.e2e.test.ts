import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { GRAPH_EXTRACTION_VERSION } from '@assistant/application/knowledge-graph';
import { getPersonDossier } from '@assistant/application/people';
import { projectPersonGraph } from '@assistant/application/people-graph-projection';
import { groupPersonRelationships } from '@assistant/application/people-relationship-review';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import type { ModelRouter } from '@assistant/core';
import {
  createOwnerKnowledgeGraphFact,
  createOwnerKnowledgeGraphFactWithRepository,
} from '@assistant/core/memory/knowledge-graph';
import { contacts, createPostgresApplicationChatPersistence, tasks } from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  FirestoreApplicationChatPersistence,
  FirestoreOwnerKnowledgeGraphFactRepository,
  getFirestorePersonGraph,
} from '@assistant/firestore';
import { isContactAliasApproval } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { disposeStore, seedBudget } from '../../../packages/firestore/src/test-store.js';
import { composeFirestoreAgent, composePostgresAgent } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { executeAgentTask } from './task-runner.js';

const subject = 'Mira Vale';
const initialAliases = ['Old nickname'];
const aliases = ['Mimi', 'M. Vale'];
const replaceText = 'Replace saved aliases for Mira Vale with Mimi, M. Vale, mimi.';
const clearText = 'Clear saved aliases for Mira Vale.';
const readText = 'What are the saved aliases for Mira Vale?';
const label = 'neighbor';
const SPACE = { provider: 'offline-test', model: 'contact-alias', dimensions: 1536, revision: '1' };
const embed = async (values: string[]) =>
  values.map(() => Array.from({ length: SPACE.dimensions }, (_, i) => (i === 0 ? 1 : 0)));

function scriptedRouter(tool: string, args: object): ModelRouter {
  const model = { ok: true, modelId: 'synthetic/contact-alias', degraded: false };
  let invoked = false;
  return {
    async route() {
      return {
        ...model,
        model: {} as never,
        thinking: false,
        decision: { mode: 'primary' },
        params: {},
        promptCostPerMTok: 0,
        completionCostPerMTok: 0,
      };
    },
    async object(role: string) {
      return {
        ...model,
        object:
          role === 'classify'
            ? { needsAction: true }
            : role === 'plan'
              ? {
                  action: 'workflow',
                  reasoning: 'Read or confirm the requested alias list.',
                  steps: ['Use the exact People tool.'],
                  missingInfo: [],
                }
              : { decision: 'publish', reasons: [] },
      };
    },
    async embeddingSpace() {
      return SPACE;
    },
    embed,
    async step(_role: string, opts: { tools?: Record<string, unknown> }) {
      if (!invoked && opts.tools?.[tool]) {
        invoked = true;
        return {
          ...model,
          text: '',
          toolCalls: [{ toolCallId: randomUUID(), toolName: tool, input: args }],
          finishReason: 'tool-calls',
        };
      }
      return {
        ...model,
        text: 'I already cleared the aliases.',
        toolCalls: [],
        finishReason: 'stop',
      };
    },
  } as unknown as ModelRouter;
}

async function household(driver: 'postgres' | 'firestore', databaseUrl = process.env.DATABASE_URL) {
  const firestoreAgentId = randomUUID();
  resetConfigForTest();
  const config = loadConfig({
    NODE_ENV: 'test',
    PERSISTENCE_DRIVER: driver,
    DATABASE_URL: databaseUrl,
    OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
    QUEUE_DRIVER: 'local',
    CHAT_RECALL_ENABLED: 'false',
    GRAPH_RAG_ENABLED: 'false',
    ...(driver === 'firestore'
      ? {
          GCP_PROJECT: 'demo-assistant-test',
          FIRESTORE_AGENT_ID: firestoreAgentId,
          FIRESTORE_EMBEDDING_SPACE: JSON.stringify(SPACE),
          ASSISTANT_WORKSPACE_ID: `contact-alias-${randomUUID()}`,
        }
      : {}),
  });
  const deps =
    driver === 'firestore' ? composeFirestoreAgent(config) : composePostgresAgent(config);
  const store = deps.firestoreStore;
  const configuredPersistence = deps.persistence;
  if (!configuredPersistence) throw new Error('Missing execution persistence');
  const persistence = configuredPersistence;
  const chat = store
    ? new FirestoreApplicationChatPersistence(store, firestoreAgentId)
    : createPostgresApplicationChatPersistence(deps.db);
  if (store) {
    await store
      .doc('agents', firestoreAgentId)
      .set({ id: firestoreAgentId, name: 'Synthetic household', timezone: 'UTC' });
    await seedBudget(store);
  }
  const { id: agentId } = await chat.resolveAgent();

  async function add(name: string, aliases: string[]) {
    const id = randomUUID();
    const row = {
      id,
      name,
      aliases,
      relationship: label,
      trust: 'known',
      identityAuthority: 'owner' as const,
      emails: [],
      phones: [],
      notes: 'Synthetic contact.',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    if (store) await store.doc('contacts', id).set({ ...row, agentId });
    else await deps.db.insert(contacts).values(row);
    return id;
  }
  async function read(id: string) {
    return store
      ? (await store.doc('contacts', id).get()).data()
      : (await deps.db.select().from(contacts).where(eq(contacts.id, id)))[0];
  }
  async function removeFixture(id: string) {
    if (store) await store.doc('contacts', id).delete();
    else await deps.db.delete(contacts).where(eq(contacts.id, id));
  }
  async function changeRevision(id: string) {
    if (store) await store.doc('contacts', id).update({ notes: 'Synthetic intervening revision.' });
    else
      await deps.db
        .update(contacts)
        .set({ notes: 'Synthetic intervening revision.' })
        .where(eq(contacts.id, id));
  }

  async function addFamilyClaims(personId: string, otherId: string) {
    const input = {
      subject: { label: 'Mira Birch', contactId: personId, kind: 'person' as const },
      object: { label: 'Rowan Reed', contactId: otherId, kind: 'person' as const },
      predicate: 'daughter_of',
      note: 'The blue folio records the parent and child relationship.',
      validity: { validFrom: null, validUntil: null },
      timing: 'present' as const,
    };
    const router = { embed, embeddingSpace: async () => SPACE };
    const save = (claim: Parameters<typeof createOwnerKnowledgeGraphFact>[1]) =>
      store
        ? createOwnerKnowledgeGraphFactWithRepository(
            {
              agentId,
              router,
              repository: new FirestoreOwnerKnowledgeGraphFactRepository(store, SPACE, agentId),
            },
            claim,
          )
        : createOwnerKnowledgeGraphFact({ agentId, router, db: deps.db }, claim);
    const selected = await save(input);
    if (!selected.relationId || !selected.memoryId)
      throw new Error('Could not seed the selected family claim');
    const equivalent = await save({
      ...input,
      subject: input.object,
      object: input.subject,
      predicate: 'parent_of',
      note: 'The green ledger independently records the parent and child relationship.',
    });
    const independent = await save({
      ...input,
      predicate: 'niece_of',
      note: 'The red index separately describes a niece relationship.',
    });
    if (!equivalent.relationId || !independent.relationId)
      throw new Error('Could not seed the retained family claims');

    async function readClaims(savedName: string) {
      const relations = store
        ? projectPersonGraph(
            savedName,
            (
              await getFirestorePersonGraph(
                store,
                agentId,
                personId,
                GRAPH_EXTRACTION_VERSION,
                new Date(),
                SPACE,
              )
            )?.edges ?? [],
          ).relations
        : ((await getPersonDossier(deps.db, personId))?.relations ?? []);
      return groupPersonRelationships(relations)
        .flatMap((section) =>
          section.groups.map((claims) =>
            claims
              .map(({ id, sourceMemoryId, otherContactId, reviewStatus }) => ({
                id,
                sourceMemoryId,
                otherContactId,
                reviewStatus,
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          ),
        )
        .sort((a, b) => (a[0]?.id ?? '').localeCompare(b[0]?.id ?? ''));
    }
    return { selected, equivalent, independent, readClaims };
  }

  async function queue(text: string, args: object, tool = 'contacts.update') {
    const { id: conversationId } = await chat.createConversation(agentId);
    const router = scriptedRouter(tool, args);
    const response = await handleChatTurn(
      new Request('https://assistant.example/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversationId,
          clientOperationId: randomUUID(),
          messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text }] }],
        }),
      }),
      { config, router, chat, persistence, ...(!store ? { db: deps.db } : {}) },
    );
    expect(response.status, await response.text()).toBe(200);
    const taskId = response.headers.get('x-async-task');
    if (!taskId) throw new Error('Missing queued owner chat task');
    const history = () => chat.listMessages(agentId, conversationId, { limit: 20 });
    const approvalPart = (parts: unknown) =>
      Array.isArray(parts)
        ? (parts as { type: string; approvalId?: string; summary?: string }[]).find(
            (part) => part.type === 'approval',
          )
        : undefined;
    return {
      taskId,
      conversationId,
      run: () => executeAgentTask({ ...deps, router }, taskId),
      async due() {
        const runAfter = new Date(0);
        if (store) await store.doc('tasks', taskId).update({ runAfter });
        else await deps.db.update(tasks).set({ runAfter }).where(eq(tasks.id, taskId));
      },
      async confirmation() {
        return (await history())?.messages.map((row) => approvalPart(row.parts)).find(Boolean);
      },
      async reply() {
        return (await history())?.messages.findLast(
          (row) => row.role === 'assistant' && row.taskId === taskId && !approvalPart(row.parts),
        )?.text;
      },
      async receipts() {
        return (await persistence.executionEvidence.taskEvidence({ agentId, taskId })).filter(
          (row) => row.toolName === tool,
        );
      },
    };
  }
  return {
    agentId,
    persistence,
    read,
    add,
    removeFixture,
    changeRevision,
    addFamilyClaims,
    queue,
    resolve(approvalId: string, decision: 'approved' | 'denied', expectedAgentId = agentId) {
      return persistence.approvals.resolve({
        approvalId,
        decision,
        via: 'web',
        expectedAgentId,
        deferNotification: true,
      });
    },
    async close() {
      if (store) await disposeStore(store);
      else await deps.db.$client.end();
    },
  };
}

describe.each(['postgres', 'firestore'] as const)(
  'F1 signed-in People alias edits (%s)',
  (driver) => {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'binds replace and clear, preserves other fields, and recovers the exact result in owner chat',
      async () => {
        if (driver === 'postgres')
          assertAllocatedTestTarget({
            databaseUrl: process.env.DATABASE_URL,
            testDatabaseUrl: process.env.TEST_DATABASE_URL,
            token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
            kind: 'standard',
          });
        else
          expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^(?:127\.0\.0\.1|localhost):\d+$/);
        const cleanupDb: Array<() => Promise<void>> = [];
        const cleanupRuntime: Array<() => Promise<void>> = [];
        async function isolated() {
          const db = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
          if (db) cleanupDb.push(db.close);
          const h = await household(driver, db?.databaseUrl);
          cleanupRuntime.push(h.close);
          return h;
        }
        try {
          const owner = await isolated();
          const other = await isolated();
          const id = await owner.add(subject, initialAliases);
          const adjacentId = await owner.add('Rowan Reed', ['R. Reed']);
          const foreignId = await other.add(subject, ['Other household alias']);
          const before = {
            target: await owner.read(id),
            adjacent: await owner.read(adjacentId),
            foreign: await other.read(foreignId),
          };

          const duplicate = await owner.add(subject, ['Second person']);
          const ambiguous = await owner.queue(replaceText, { subject, aliases });
          await ambiguous.run();
          expect(await ambiguous.confirmation()).toBeUndefined();
          expect(await ambiguous.reply()).toMatch(/more than one person/i);
          const ambiguity = (await ambiguous.receipts())[0];
          expect(ambiguity?.result).toMatchObject({ outcome: 'ambiguous_contact' });
          await owner.removeFixture(duplicate);

          const omitted = await owner.queue(replaceText, { subject });
          await omitted.run();
          expect(await omitted.confirmation()).toBeUndefined();
          expect(await owner.read(id)).toEqual(before.target);
          const implicitClear = await owner.queue(replaceText, { subject, aliases: [] });
          await implicitClear.run();
          expect(await implicitClear.confirmation()).toBeUndefined();
          expect(await owner.read(id)).toEqual(before.target);

          async function confirmable(text: string, list: string[]) {
            const turn = await owner.queue(text, { subject, aliases: list });
            expect((await turn.run()).outcome).toBe('parked');
            const confirmation = await turn.confirmation();
            if (!confirmation?.approvalId) throw new Error('Missing chat approval');
            expect(confirmation.summary).toContain(subject);
            return { turn, confirmation, approvalId: confirmation.approvalId };
          }
          const declined = await confirmable(clearText, []);
          expect((await owner.resolve(declined.approvalId, 'denied')).ok).toBe(true);
          await declined.turn.due();
          expect((await declined.turn.run()).outcome).toBe('done');
          expect(await declined.turn.reply()).toBe('I kept the saved aliases.');
          const denial = (await declined.turn.receipts())[0];
          expect(denial?.status).toBe('denied');
          expect(await owner.read(id)).toEqual(before.target);

          const stale = await confirmable(replaceText, aliases);
          await owner.changeRevision(id);
          const revised = await owner.read(id);
          expect((await owner.resolve(stale.approvalId, 'approved')).ok).toBe(true);
          await stale.turn.due();
          expect((await stale.turn.run()).outcome).toBe('done');
          const staleReceipt = (await stale.turn.receipts())[0];
          expect(staleReceipt?.result).toMatchObject({ outcome: 'stale_target' });
          expect(await owner.read(id)).toEqual(revised);

          const collisions = [];
          for (const proposed of ['rowan reed', 'r. reed']) {
            const collision = await confirmable(
              `Replace saved aliases for ${subject} with ${proposed}.`,
              [proposed],
            );
            expect((await owner.resolve(collision.approvalId, 'approved')).ok).toBe(true);
            await collision.turn.due();
            expect((await collision.turn.run()).outcome).toBe('done');
            const receipt = (await collision.turn.receipts())[0];
            expect(receipt?.result).toMatchObject({ outcome: 'alias_collision' });
            expect(await owner.read(id)).toEqual(revised);
            collisions.push(receipt);
          }

          async function change(text: string, list: string[]) {
            const { turn, approvalId, confirmation } = await confirmable(text, list);
            expect((await other.resolve(approvalId, 'approved')).ok).toBe(false);
            expect((await owner.resolve(approvalId, 'approved', other.agentId)).ok).toBe(false);
            expect((await owner.resolve(approvalId, 'approved')).ok).toBe(true);
            await turn.due();
            const load = owner.persistence.toolExecution.load.bind(owner.persistence.toolExecution);
            const interruption = vi
              .spyOn(owner.persistence.toolExecution, 'load')
              .mockImplementation(async (...args) => {
                const result = await load(...args);
                if (result?.task.id === turn.taskId && result.toolCall.status === 'succeeded')
                  throw new Error('synthetic stop after aliases commit');
                return result;
              });
            try {
              expect(await turn.run()).toMatchObject({
                outcome: 'failed',
                detail: expect.stringContaining('synthetic stop after aliases commit'),
              });
            } finally {
              interruption.mockRestore();
            }
            expect(await turn.reply()).toBeUndefined();
            const committed = (await turn.receipts())[0];
            const binding = (committed?.args as { _approvedContact?: unknown } | undefined)
              ?._approvedContact;
            expect(isContactAliasApproval(binding)).toBe(true);
            expect(binding).toMatchObject({
              agentId: owner.agentId,
              contactId: id,
              name: subject,
              expectedVersion: expect.any(String),
              aliases: list,
            });
            expect(committed?.result).toMatchObject({
              ok: true,
              outcome: 'updated',
              operationId: `${turn.taskId}-contacts-update`,
              contact: { id, name: subject, aliases: list },
            });
            const canonical = await owner.read(id);
            expect(canonical).toEqual({
              ...revised,
              aliases: list,
              updatedAt: canonical?.updatedAt,
            });

            await turn.due();
            expect((await turn.run()).outcome).toBe('done');
            const resumed = await turn.receipts();
            expect(resumed).toEqual([committed]);
            const repeatedConfirmation = await owner.resolve(approvalId, 'approved');
            expect(repeatedConfirmation.ok).toBe(false);
            expect(await turn.receipts()).toEqual([committed]);
            expect(await owner.read(id)).toEqual(canonical);
            const fresh = await owner.queue(readText, { subject }, 'contacts.aliases');
            expect((await fresh.run()).outcome).toBe('done');
            expect(fresh.conversationId).not.toBe(turn.conversationId);
            const expected = list.length
              ? `Saved aliases for ${subject}:\n${list.map((alias) => `- ${alias}`).join('\n')}`
              : `${subject} has no saved aliases.`;
            expect(await turn.reply()).toBe(expected);
            expect(await fresh.reply()).toBe(expected);
            const lookup = (await fresh.receipts())[0];
            expect(lookup?.result).toEqual({
              outcome: 'found',
              contact: { id, name: subject, aliases: list },
            });
            return {
              approvalId,
              confirmation,
              committed,
              resumed,
              repeatedConfirmation,
              canonical,
              fresh: {
                conversationId: fresh.conversationId,
                reply: await fresh.reply(),
                lookup,
              },
            };
          }

          const replacement = await change(replaceText, aliases);
          const clear = await change(clearText, []);

          const personId = await owner.add('Mira Birch', ['M. Birch']);
          const family = await owner.addFamilyClaims(personId, adjacentId);
          const claimsBefore = await family.readClaims('Mira Birch');
          expect(claimsBefore.map((claims) => claims.length).sort()).toEqual([1, 2]);
          expect(
            claimsBefore
              .flat()
              .every(
                ({ otherContactId, reviewStatus }) =>
                  otherContactId === adjacentId && reviewStatus === 'confirmed',
              ),
          ).toBe(true);
          const prior = await owner.read(personId);
          async function identityEdit(
            text: string,
            args: { subject: string; newName?: string; relationship?: string },
            expected: { name: string; relationship: string; aliases: string[] },
          ) {
            const turn = await owner.queue(text, args);
            expect((await turn.run()).outcome).toBe('parked');
            const confirmation = await turn.confirmation();
            if (!confirmation?.approvalId) throw new Error('Missing People confirmation');
            expect(confirmation.summary).toContain(args.subject);
            expect(
              (await owner.resolve(confirmation.approvalId, 'approved', other.agentId)).ok,
            ).toBe(false);
            expect((await owner.resolve(confirmation.approvalId, 'approved')).ok).toBe(true);
            await turn.due();

            const load = owner.persistence.toolExecution.load.bind(owner.persistence.toolExecution);
            const interrupt = vi
              .spyOn(owner.persistence.toolExecution, 'load')
              .mockImplementation(async (...loadArgs) => {
                const loaded = await load(...loadArgs);
                if (loaded?.task.id === turn.taskId && loaded.toolCall.status === 'succeeded')
                  throw new Error('synthetic stop after contact edit');
                return loaded;
              });
            try {
              expect(await turn.run()).toMatchObject({
                outcome: 'failed',
                detail: expect.stringContaining('synthetic stop after contact edit'),
              });
            } finally {
              interrupt.mockRestore();
            }
            const committed = (await turn.receipts())[0];
            const requestedFields =
              args.newName === undefined
                ? { relationship: args.relationship }
                : { newName: args.newName };
            expect(committed).toMatchObject({
              args: {
                _approvedContact: {
                  agentId: owner.agentId,
                  contactId: personId,
                  name: args.subject,
                  expectedVersion: expect.any(String),
                  ...requestedFields,
                },
              },
              result: { ok: true, outcome: 'updated', contact: { id: personId, ...expected } },
            });
            const canonical = await owner.read(personId);
            expect(canonical).toEqual({ ...prior, ...expected, updatedAt: canonical?.updatedAt });
            await turn.due();
            expect((await turn.run()).outcome).toBe('done');
            const resumed = await turn.receipts();
            expect(resumed).toEqual([committed]);
            expect(await owner.read(personId)).toEqual(canonical);
            expect(await turn.reply()).toContain(
              args.newName
                ? `Renamed ${args.subject} to ${args.newName}`
                : args.relationship
                  ? `is ${args.relationship}`
                  : 'is unset',
            );
            const fresh = await owner.queue(
              `Show saved details for ${expected.name}.`,
              { subject: expected.name },
              'contacts.details',
            );
            expect((await fresh.run()).outcome).toBe('done');
            expect(fresh.conversationId).not.toBe(turn.conversationId);
            const lookup = (await fresh.receipts())[0];
            const reply = await fresh.reply();
            expect(lookup?.result).toEqual({
              outcome: 'found',
              contact: { id: personId, ...expected },
            });
            expect(reply).toBe(
              `Saved in People as ${expected.name}. The saved relationship label for ${expected.name} is ${expected.relationship || 'unset'}.`,
            );
            return { confirmation, committed, resumed, canonical, fresh: { reply, lookup } };
          }

          const renamed = await identityEdit(
            'Rename my saved contact Mira Birch to Mira Alder.',
            { subject: 'Mira Birch', newName: 'Mira Alder' },
            { name: 'Mira Alder', relationship: label, aliases: ['M. Birch', 'Mira Birch'] },
          );
          const labelSet = await identityEdit(
            'Set my saved contact Mira Alder’s relationship label to reading partner.',
            { subject: 'Mira Alder', relationship: 'reading partner' },
            {
              name: 'Mira Alder',
              relationship: 'reading partner',
              aliases: ['M. Birch', 'Mira Birch'],
            },
          );
          const labelClear = await identityEdit(
            'Clear my saved contact Mira Alder’s relationship label.',
            { subject: 'Mira Alder', relationship: '' },
            { name: 'Mira Alder', relationship: '', aliases: ['M. Birch', 'Mira Birch'] },
          );

          const claimsAfterEdits = await family.readClaims('Mira Alder');
          expect(claimsAfterEdits).toEqual(claimsBefore);
          const forget = await owner.queue(
            'Forget my saved note about "blue folio".',
            { selector: 'blue folio' },
            'memory.forget',
          );
          expect((await forget.run()).outcome).toBe('parked');
          const forgetApproval = await forget.confirmation();
          if (!forgetApproval?.approvalId) throw new Error('Missing saved-note confirmation');
          expect(await family.readClaims('Mira Alder')).toEqual(claimsBefore);
          expect((await owner.resolve(forgetApproval.approvalId, 'approved')).ok).toBe(true);
          await forget.due();
          expect((await forget.run()).outcome).toBe('done');
          const forgetReceipt = (await forget.receipts())[0];
          expect(forgetReceipt?.result).toMatchObject({
            outcome: 'forgotten',
            memoryId: family.selected.memoryId,
          });
          expect(await forget.reply()).toContain('I removed that item from saved Memory.');
          const claimsAfterForget = await family.readClaims('Mira Alder');
          expect(
            claimsAfterForget
              .flat()
              .map(({ id }) => id)
              .sort(),
          ).toEqual([family.equivalent.relationId, family.independent.relationId].sort());
          const afterForget = await owner.queue(
            'Show saved details for Mira Alder.',
            { subject: 'Mira Alder' },
            'contacts.details',
          );
          expect((await afterForget.run()).outcome).toBe('done');
          expect((await afterForget.receipts())[0]?.result).toMatchObject({
            outcome: 'found',
            contact: {
              id: personId,
              name: 'Mira Alder',
              relationship: '',
              aliases: ['M. Birch', 'Mira Birch'],
            },
          });

          const staleLabel = await owner.queue(
            'Set my saved contact Mira Alder’s relationship label to reading partner.',
            { subject: 'Mira Alder', relationship: 'reading partner' },
          );
          expect((await staleLabel.run()).outcome).toBe('parked');
          const labelApproval = await staleLabel.confirmation();
          if (!labelApproval?.approvalId)
            throw new Error('Missing relationship label confirmation');
          await owner.changeRevision(personId);
          const newerContact = await owner.read(personId);
          expect((await owner.resolve(labelApproval.approvalId, 'approved')).ok).toBe(true);
          await staleLabel.due();
          expect((await staleLabel.run()).outcome).toBe('done');
          const staleLabelReceipt = (await staleLabel.receipts())[0];
          expect(staleLabelReceipt?.result).toMatchObject({ ok: false, outcome: 'stale_target' });
          expect(await owner.read(personId)).toEqual(newerContact);

          console.info(
            'F1_CONTACT_IDENTITY_EVIDENCE',
            JSON.stringify({
              driver,
              prior,
              renamed,
              labelSet,
              labelClear,
              staleLabelReceipt,
              peopleReview: {
                claimsBefore,
                claimsAfterEdits,
                forgetReceipt,
                claimsAfterForget,
                freshAfterForget: await afterForget.reply(),
              },
            }),
          );

          expect(await owner.read(adjacentId)).toEqual(before.adjacent);
          expect(await other.read(foreignId)).toEqual(before.foreign);
          const foreign = await other.queue(readText, { subject }, 'contacts.aliases');
          expect((await foreign.run()).outcome).toBe('done');
          expect(await foreign.reply()).toBe(
            'Saved aliases for Mira Vale:\n- Other household alias',
          );
          console.info(
            'F1_CONTACT_ALIAS_EVIDENCE',
            JSON.stringify({
              driver,
              before,
              ambiguity,
              denial,
              staleReceipt,
              collisions,
              replacement,
              clear,
              adjacentAfter: await owner.read(adjacentId),
              foreignAfter: await other.read(foreignId),
              foreignLookup: await foreign.receipts(),
            }),
          );
        } finally {
          try {
            await Promise.all(cleanupRuntime.map((close) => close()));
          } finally {
            await Promise.all(cleanupDb.map((close) => close()));
            resetConfigForTest();
          }
        }
      },
      90_000,
    );
  },
);
