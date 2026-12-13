import { randomUUID } from 'node:crypto';
import { captureOwnerWritingSample, type ModelRouter } from '@assistant/core';
import { runMemoryExtraction } from '@assistant/core/memory/extraction';
import type { Db } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreOwnerCardCompilationRepository,
} from '@assistant/firestore';
import {
  type ExecutionPersistence,
  embeddingSpaceIdentityKey,
  type MemoryToolRepository,
  type VoiceContextRepository,
} from '@assistant/persistence';
import { registerPortableMemoryTools, type ToolContext, ToolRegistry } from '@assistant/tools';
import { describe, expect, it, vi } from 'vitest';
import { FirestorePrivacyErasureRepository } from '../../../packages/firestore/src/privacy-erasure.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';

const SPACE = { provider: 'synthetic', model: 'privacy-race', dimensions: 1536, revision: 'v1' };
const VECTOR = [1, ...new Array(1535).fill(0)];
const SAMPLE =
  'I prefer to plan quiet weekend walks with a notebook and a thermos of tea before meeting my friends.';

function barrier() {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Writer did not reach source-work barrier')),
              5000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async pause() {
      entered();
      await resumed;
    },
  };
}

function routerAtEmbedding(gate: ReturnType<typeof barrier>, fact: string): ModelRouter {
  return {
    async embeddingSpace() {
      return SPACE;
    },
    async embeddingSpaceKey() {
      return embeddingSpaceIdentityKey(SPACE);
    },
    async object() {
      return {
        ok: true,
        modelId: 'synthetic',
        degraded: false,
        object: {
          facts: [
            {
              content: fact,
              kind: 'preference',
              category: 'knowledge',
              subject: { type: 'owner' },
              relationship: '',
              domain: 'preferences',
              importance: 3,
              confidence: 0.9,
              validFrom: '',
            },
          ],
          occasions: [],
        },
      };
    },
    async embed(texts: string[]) {
      await gate.pause();
      return texts.map(() => VECTOR);
    },
  } as unknown as ModelRouter;
}

async function memorySaveAtEmbedding(
  memory: MemoryToolRepository,
  router: ModelRouter,
  input: { agentId: string; taskId: string; db: Db; fact: string },
) {
  const registry = registerPortableMemoryTools(new ToolRegistry(), {
    memory,
    embed: (texts) => router.embed(texts, { expectedSpace: SPACE }),
    embedWithIdentity: async (texts) => ({
      embeddings: await router.embed(texts, { expectedSpace: SPACE }),
      embeddingSpaceKey: embeddingSpaceIdentityKey(SPACE),
    }),
  });
  const tool = registry.get('memory.save')?.tool;
  if (!tool) throw new Error('Missing real memory.save tool');
  return tool.execute(
    tool.inputSchema.parse({
      content: input.fact,
      category: 'knowledge',
      kind: 'preference',
      subject: `Privacy race ${input.taskId}`,
    }),
    {
      agentId: input.agentId,
      taskId: input.taskId,
      db: input.db,
      trust: 'owner',
      tainted: false,
      now: () => new Date(),
      signal: new AbortController().signal,
      log: async () => {},
    } as ToolContext,
  );
}

type WriterKind = 'extraction' | 'voice' | 'memory_save';

type WriterRunInput = {
  kind: WriterKind;
  db: Db;
  agentId: string;
  taskId: string;
  fact: string;
  router: ModelRouter;
  memory: MemoryToolRepository;
  voice: Db | VoiceContextRepository;
  persistence?: ExecutionPersistence;
  lease?: () => { taskId: string; leaseToken: string };
};

async function runWriter(input: WriterRunInput) {
  if (input.kind === 'extraction') {
    return runMemoryExtraction(
      {
        db: input.db,
        router: input.router,
        ...(input.persistence ? { persistence: input.persistence } : {}),
      },
      {
        taskId: input.taskId,
        agentId: input.agentId,
        ...(input.lease ? { lease: input.lease } : {}),
      },
    );
  }
  if (input.kind === 'voice') {
    return captureOwnerWritingSample(input.voice, input.router, {
      text: `${SAMPLE} ${randomUUID()}`,
      register: 'chat',
    });
  }
  return memorySaveAtEmbedding(input.memory, input.router, {
    agentId: input.agentId,
    taskId: input.taskId,
    db: input.db,
    fact: input.fact,
  });
}

function savedCount(outcome: unknown): number {
  if (
    typeof outcome !== 'object' ||
    outcome === null ||
    !('saved' in outcome) ||
    typeof outcome.saved !== 'number'
  )
    throw new Error('Expected extraction result with a numeric saved count');
  return outcome.saved;
}

async function seedOwnerCardSource(store: ReturnType<typeof emulatorStore>) {
  const agentId = randomUUID();
  const contactId = randomUUID();
  const memoryId = randomUUID();
  const secret = `Private source fact ${randomUUID()}`;
  const now = new Date();
  await store.doc('agents', agentId).set({ id: agentId, name: 'Owner', timezone: 'UTC' });
  await store.doc('contacts', contactId).set(
    encodeRecord({
      id: contactId,
      name: 'Owner',
      trust: 'owner',
      aliases: [],
      emails: [],
      phones: [],
      relationship: '',
      notes: '',
      createdAt: now,
      updatedAt: now,
    }),
  );
  await store.doc('memories', memoryId).set(
    encodeRecord({
      id: memoryId,
      agentId,
      subjectContactId: contactId,
      kind: 'fact',
      category: 'knowledge',
      content: secret,
      contentHash: randomUUID(),
      confidence: '0.80',
      importance: 4,
      originTrust: 'owner',
      quarantined: false,
      supersededById: null,
      expiresAt: null,
      validFrom: null,
      validUntil: null,
      pinned: false,
      domain: 'home',
      createdAt: now,
    }),
  );
  await store
    .doc('ownerCards', agentId)
    .set(encodeRecord({ agentId, content: 'previous card', compiledAt: now }));
  return { agentId, secret, now };
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore owner card publication versus owner erasure',
  () => {
    it('publishes nothing while an erasure is active and its sources still exist', async () => {
      const store = emulatorStore();
      try {
        const { agentId, now } = await seedOwnerCardSource(store);
        // An erasure that has fenced the owner but not yet removed the memories,
        // as after an interrupted run that the next sweep will resume.
        await store
          .doc('privacyErasureJobs', agentId)
          .set(encodeRecord({ agentId, generation: randomUUID(), status: 'active' }));
        const published = await new FirestoreOwnerCardCompilationRepository(store).compile({
          agentId,
          now,
          render: ({ ownerFacts }) => ownerFacts.map((fact) => fact.content).join('\n'),
        });
        expect(published).toBe('');
        expect((await store.doc('ownerCards', agentId).get()).get('content')).toBe('previous card');
      } finally {
        await disposeStore(store);
      }
    });

    it('leaves no card built from erased sources once a racing erasure completes', async () => {
      const store = emulatorStore();
      const gate = barrier();
      const runTransaction = store.db.runTransaction.bind(store.db);
      try {
        const { agentId, secret, now } = await seedOwnerCardSource(store);
        const rendered: string[] = [];
        let attempts = 0;
        // Hold the compile after it has read the source fact and buffered the card
        // write, so the erasure starts while that publication is still uncommitted.
        const hold = vi.spyOn(store.db, 'runTransaction').mockImplementationOnce((work, options) =>
          runTransaction(async (tx) => {
            const result = await work(tx);
            if (attempts++ === 0) await gate.pause();
            return result;
          }, options),
        );
        const compiling = new FirestoreOwnerCardCompilationRepository(store).compile({
          agentId,
          now,
          render: ({ ownerFacts }) => {
            const content = ownerFacts.map((fact) => fact.content).join('\n');
            rendered.push(content);
            return content;
          },
        });
        let erasing: Promise<void> | undefined;
        try {
          await gate.wait();
          const erasure = new FirestorePrivacyErasureRepository(store, agentId);
          erasing = erasure.erase().then(() => erasure.complete());
          // Let the erasure reach the held publication before it is released.
          await new Promise((resolve) => setTimeout(resolve, 200));
        } finally {
          gate.release();
          hold.mockRestore();
        }
        const published = await compiling;
        await erasing;
        expect(rendered[0]).toContain(secret);
        // Either the publication committed first and the erasure blanked it, or the
        // erasure won and the retried compile saw it and published nothing.
        expect(published === '' || published.includes(secret)).toBe(true);
        expect((await store.doc('ownerCards', agentId).get()).get('content')).toBe('');
        expect((await store.doc('privacyErasureJobs', agentId).get()).get('status')).toBe(
          'complete',
        );
        expect(
          (await store.collection('memories').where('agentId', '==', agentId).get()).empty,
        ).toBe(true);
      } finally {
        gate.release();
        await disposeStore(store);
      }
    }, 30_000);
  },
);

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore asynchronous writers versus completed owner erasure',
  () => {
    it.each(['extraction', 'voice', 'memory_save'] as const)(
      'rejects stale %s output after erasure completes',
      async (kind) => {
        const store = emulatorStore();
        const gate = barrier();
        try {
          const agentId = randomUUID();
          const conversationId = randomUUID();
          const fact = `The owner prefers quiet walks (${randomUUID()}).`;
          const now = new Date();
          await store.doc('agents', agentId).set({ id: agentId, name: 'Owner', timezone: 'UTC' });
          await store.doc('conversations', conversationId).set(
            encodeRecord({
              id: conversationId,
              agentId,
              trust: 'owner',
              channel: 'chat',
              archivedAt: null,
              createdAt: now,
              updatedAt: now,
            }),
          );
          const messageId = randomUUID();
          await store.doc('messages', messageId).set(
            encodeRecord({
              id: messageId,
              conversationId,
              role: 'user',
              origin: 'owner',
              text: fact,
              hiddenAt: null,
              createdAt: now,
            }),
          );
          const sampleId = randomUUID();
          await store
            .doc('writingSamples', sampleId)
            .set({ id: sampleId, agentId, text: SAMPLE, register: 'email_casual' });
          const persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'memory.extract' } },
          });
          const claimed = await persistence.tasks.claim(task.id);
          if (!claimed?.leaseToken) throw new Error('Could not claim extraction task');
          const router = routerAtEmbedding(gate, fact);
          const noSql = new Proxy({} as Db, {
            get() {
              throw new Error('Unexpected SQL access');
            },
          });
          const voice = persistence.voiceContext;
          if (!voice) throw new Error('Missing voice repository');
          const pending =
            kind === 'extraction'
              ? runMemoryExtraction(
                  { db: noSql, router, persistence },
                  {
                    taskId: task.id,
                    agentId,
                    lease: () => ({ taskId: task.id, leaseToken: claimed.leaseToken as string }),
                  },
                ).then(
                  (value) => ({ value, error: null }),
                  (error: unknown) => ({ value: null, error }),
                )
              : kind === 'memory_save'
                ? memorySaveAtEmbedding(persistence.memory, router, {
                    agentId,
                    taskId: task.id,
                    db: noSql,
                    fact,
                  }).then(
                    (value) => ({ value, error: null }),
                    (error: unknown) => ({ value: null, error }),
                  )
                : captureOwnerWritingSample(voice, router, {
                    text: `${SAMPLE} ${randomUUID()}`,
                    register: 'chat',
                  }).then(
                    (value) => ({ value, error: null }),
                    (error: unknown) => ({ value: null, error }),
                  );
          try {
            await Promise.race([
              gate.wait(),
              pending.then((outcome) => {
                throw outcome.error ?? new Error('Writer completed before embedding');
              }),
            ]);
            const erasure = new FirestorePrivacyErasureRepository(store, agentId);
            await erasure.erase();
            expect(await erasure.pendingAssets()).toEqual([]);
            await erasure.complete();
            expect((await store.doc('privacyErasureJobs', agentId).get()).get('status')).toBe(
              'complete',
            );
            expect((await store.collection('writingSamples').get()).empty).toBe(true);
          } finally {
            gate.release();
          }
          const outcome = await pending;
          if (kind !== 'voice')
            expect(String(outcome.error)).toMatch(/privacy erasure|lease lost/i);
          else expect(outcome.value).toBe(false);
          expect((await store.collection('memories').get()).empty).toBe(true);
          expect(
            (
              await store
                .collection('contacts')
                .where('name', '==', `Privacy race ${task.id}`)
                .get()
            ).empty,
          ).toBe(true);
          expect((await store.collection('writingSamples').get()).empty).toBe(true);
          expect((await store.collection('preparedMemoryExtractions').get()).empty).toBe(true);
        } finally {
          gate.release();
          await disposeStore(store);
        }
      },
      30_000,
    );

    it.each(['extraction', 'voice', 'memory_save'] as const)(
      'persists %s output with the same configured embedding identity before erasure',
      async (kind) => {
        const store = emulatorStore();
        const gate = barrier();
        try {
          const agentId = randomUUID();
          const conversationId = randomUUID();
          const fact = `The owner prefers quiet walks (${randomUUID()}).`;
          const now = new Date();
          await store.doc('agents', agentId).set({ id: agentId, name: 'Owner', timezone: 'UTC' });
          await store.doc('conversations', conversationId).set(
            encodeRecord({
              id: conversationId,
              agentId,
              trust: 'owner',
              channel: 'chat',
              archivedAt: null,
              createdAt: now,
              updatedAt: now,
            }),
          );
          const messageId = randomUUID();
          await store.doc('messages', messageId).set(
            encodeRecord({
              id: messageId,
              conversationId,
              role: 'user',
              origin: 'owner',
              text: fact,
              hiddenAt: null,
              createdAt: now,
            }),
          );
          const persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'memory.extract' } },
          });
          const claimed = await persistence.tasks.claim(task.id);
          if (!claimed?.leaseToken) throw new Error('Could not claim writer control task');
          const router = routerAtEmbedding(gate, fact);
          const noSql = new Proxy({} as Db, {
            get() {
              throw new Error('Unexpected SQL access');
            },
          });
          const voice = persistence.voiceContext;
          const memory = persistence.memory;
          if (!voice || !memory) throw new Error('Missing Firestore writer repositories');
          const pending = runWriter({
            kind,
            db: noSql,
            agentId,
            taskId: task.id,
            fact,
            router,
            memory,
            voice,
            persistence,
            lease: () => ({ taskId: task.id, leaseToken: claimed.leaseToken as string }),
          });
          await gate.wait();
          gate.release();
          const outcome = await pending;
          if (kind === 'extraction') expect(savedCount(outcome)).toBeGreaterThan(0);
          if (kind === 'voice') expect(outcome).toBe(true);
          if (kind === 'memory_save') expect(outcome).toMatchObject({ saved: true });
          if (kind !== 'voice')
            expect(
              (await store.collection('memories').where('agentId', '==', agentId).get()).empty,
            ).toBe(false);
          if (kind === 'voice')
            expect(
              (await store.collection('writingSamples').where('agentId', '==', agentId).get())
                .empty,
            ).toBe(false);
        } finally {
          gate.release();
          await disposeStore(store);
        }
      },
      30_000,
    );
  },
);
