import { randomUUID } from 'node:crypto';
import { assembleDiscussionFrame } from '@assistant/core/memory/discussion-frame';
import { recallRelevantContext } from '@assistant/core/memory/recall';
import {
  embeddingSpaceKey,
  FirestoreHistoryRecallRepository,
  FirestoreRecallSurfacingRepository,
} from '@assistant/firestore';
import {
  type EmbeddingSpace,
  embeddingSpaceIdentityKey,
  type RecallSurfacingRepository,
} from '@assistant/persistence';
import { FieldValue } from '@google-cloud/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fuseContextCandidates } from '../../../packages/core/src/memory/context-fusion.js';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';

const space: EmbeddingSpace = {
  provider: 'offline-test',
  model: 'hashed-token',
  dimensions: 1536,
  revision: '1',
};
const oldAt = new Date('2025-01-01T12:00:00.000Z');
const liveAt = new Date('2026-10-07T12:00:00.000Z');

/** Deterministic local embedding port; it ranks token overlap, not semantic answers. */
function localEmbedding(text: string): number[] {
  const vector = new Array<number>(1536).fill(0);
  for (const token of text.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
    let hash = 2166136261;
    for (const char of token) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0;
    const index = hash % vector.length;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return magnitude ? vector.map((value) => value / magnitude) : vector;
}

type Scenario = {
  name: string;
  query: string;
  source: string;
  expected: boolean;
  trust?: string;
  sourceAgent?: 'owner' | 'foreign';
  live?: boolean;
  blank?: boolean;
  antecedent?: string;
};

const scenarios: Scenario[] = [
  {
    name: 'retrieves a matching owner topic',
    query: 'garden plan basil raised beds',
    source: 'garden plan basil raised beds',
    expected: true,
  },
  {
    name: 'resolves a pronoun through the supplied antecedent frame',
    query: 'what did I choose for it',
    source: 'we discussed cedar deck stain and chose dark walnut',
    expected: true,
    antecedent: 'We discussed cedar deck stain and chose dark walnut.',
  },
  {
    name: 'abstains on an ambiguous pronoun without an antecedent',
    query: 'what did I choose for it',
    source: 'cedar deck stain dark walnut',
    expected: false,
  },
  {
    name: 'does not retrieve an unrelated topic',
    query: 'garden plan basil raised beds',
    source: 'airport shuttle terminal schedule',
    expected: false,
  },
  {
    name: 'excludes a stranger-trust conversation',
    query: 'security key recovery code device',
    source: 'security key recovery code device',
    expected: false,
    trust: 'unknown',
  },
  {
    name: 'excludes another owner namespace',
    query: 'tax folder quarterly estimate',
    source: 'tax folder quarterly estimate',
    expected: false,
    sourceAgent: 'foreign',
  },
  {
    name: 'excludes content already inside the live conversation window',
    query: 'live discussion garden plan basil',
    source: 'live discussion garden plan basil',
    expected: false,
    live: true,
  },
  {
    name: 'allows trusted owner history from another conversation',
    query: 'weekly meal lentils spinach',
    source: 'weekly meal lentils spinach',
    expected: true,
  },
  {
    name: 'allows trusted owner context from another conversation',
    query: 'printer setup duplex tray',
    source: 'printer setup duplex tray',
    expected: true,
  },
  {
    name: 'rejects empty source text even when its vector is nearby',
    query: 'empty source text sentinel',
    source: 'empty source text sentinel',
    expected: false,
    blank: true,
  },
  {
    name: 'keeps query and source identity evidence on the selected result',
    query: 'passport renewal appointment',
    source: 'passport renewal appointment',
    expected: true,
  },
  {
    name: 'uses discussion framing without turning a reference into authority',
    query: 'which one did I choose',
    source: 'we compared the blue ceramic tile with the white stone tile',
    expected: true,
    antecedent: 'We compared the blue ceramic tile with the white stone tile.',
  },
  {
    name: 'does not infer a referent from an unrelated antecedent',
    query: 'what did I choose for that',
    source: 'blue ceramic tile white stone tile',
    expected: false,
    antecedent: 'We talked about the weather forecast.',
  },
  {
    name: 'excludes a recent message from the already-visible live tail',
    query: 'recent visible call notes',
    source: 'recent visible call notes',
    expected: false,
    live: true,
  },
  {
    name: 'selects a bounded source with stable provenance',
    query: 'renew library card address',
    source: 'renew library card address',
    expected: true,
  },
];

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'source-grounded offline recall scenarios (actual Firestore adapters)',
  () => {
    let fsStore: InstallationStore;

    beforeEach(() => {
      fsStore = emulatorStore();
    });
    afterEach(async () => {
      await disposeStore(fsStore);
    });

    async function actualRecall(scenario: Scenario) {
      const ownerId = 'owner';
      const sourceAgentId = scenario.sourceAgent === 'foreign' ? 'foreign-owner' : ownerId;
      const sourceConversationId = randomUUID();
      const liveConversationPlaceholder = randomUUID();
      const messageId = randomUUID();
      const sourceDate = scenario.live ? liveAt : oldAt;
      await fsStore.doc('conversations', sourceConversationId).set({
        id: sourceConversationId,
        agentId: sourceAgentId,
        trust: scenario.trust ?? 'owner',
      });
      await fsStore.doc('messages', messageId).set({
        id: messageId,
        conversationId: sourceConversationId,
        role: 'user',
        text: scenario.blank ? '' : scenario.source,
        createdAt: sourceDate,
        embedding: FieldValue.vector(localEmbedding(scenario.source)),
        embeddingSpace: embeddingSpaceKey(space),
      });
      const store = new FirestoreHistoryRecallRepository(fsStore, space);
      const surfacing: RecallSurfacingRepository = new FirestoreRecallSurfacingRepository(fsStore);

      let queryText = scenario.query;
      if (scenario.antecedent) {
        queryText = assembleDiscussionFrame({
          currentText: scenario.query,
          turns: [{ role: 'user', text: scenario.antecedent }],
        }).queryText;
      }
      const result = await recallRelevantContext(
        store,
        {
          agentId: ownerId,
          queryText,
          embed: async ([text]) => [localEmbedding(text ?? '')],
          exclude: {
            conversationId: scenario.live ? sourceConversationId : liveConversationPlaceholder,
            sinceCreatedAt: liveAt,
          },
        },
        {
          limit: 4,
          minSimilarity: 0.35,
          embeddingSpaceKey: embeddingSpaceIdentityKey(space),
          isSuppressed: async (sourceKey, sourceRevision) =>
            (await surfacing.suppressed(ownerId, [sourceKey], { [sourceKey]: sourceRevision })).has(
              sourceKey,
            ),
        },
      );
      const fused = fuseContextCandidates(result.rankedContext ?? [], { limit: 4, maxBytes: 1000 });
      return { result, fused, surfacing, store, agentId: ownerId, messageId };
    }

    for (const scenario of scenarios) {
      it(scenario.name, async () => {
        const outcome = await actualRecall(scenario);
        expect(Boolean(outcome.fused.block)).toBe(scenario.expected);
        if (scenario.expected) {
          expect(outcome.fused.sources.length).toBeGreaterThan(0);
          expect(
            outcome.fused.sources.every((source) => source.surfaceKey && source.sourceRevision),
          ).toBe(true);
        } else {
          expect(outcome.fused.sources).toEqual([]);
        }
      });
    }

    it('enforces current-version mute and allows a newer source revision', async () => {
      const scenario: Scenario = {
        name: 'revision suppression',
        query: 'changed source revision garden plan',
        source: 'changed source revision garden plan',
        expected: true,
      };
      const first = await actualRecall(scenario);
      const source = first.result.sources[0];
      if (!source?.surfaceKey || !source.sourceRevision)
        throw new Error('Missing recall provenance');
      await first.surfacing.recordSurfaced({
        agentId: first.agentId,
        messageId: first.messageId,
        refs: [
          { sourceKey: source.surfaceKey, sourceRevision: source.sourceRevision, kind: 'chat' },
        ],
      });
      await first.surfacing.setSuppressed({
        agentId: first.agentId,
        sourceKey: source.surfaceKey,
        expectedSourceRevision: source.sourceRevision,
        suppressed: true,
      });
      const recall = (queryText: string) =>
        recallRelevantContext(
          // actualRecall seeded and returned the exact same actual repository.
          first.store,
          {
            agentId: first.agentId,
            queryText,
            embed: async ([text]) => [localEmbedding(text ?? '')],
            exclude: { conversationId: randomUUID(), sinceCreatedAt: liveAt },
          },
          {
            minSimilarity: 0.35,
            embeddingSpaceKey: embeddingSpaceIdentityKey(space),
            isSuppressed: async (key, revision) =>
              (await first.surfacing.suppressed(first.agentId, [key], { [key]: revision })).has(
                key,
              ),
          },
        );
      expect((await recall(scenario.query)).block).toBe('');
      const revised = 'changed source revision garden plan latest';
      await fsStore.doc('messages', first.messageId).update({
        text: revised,
        embedding: FieldValue.vector(localEmbedding(revised)),
        embeddingSpace: embeddingSpaceKey(space),
      });
      expect((await recall(revised)).block).toContain('latest');
    });
  },
);
