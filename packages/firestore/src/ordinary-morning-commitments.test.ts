import { randomUUID } from 'node:crypto';
import {
  briefingMessageKey,
  commitmentDueMomentKey,
  MORNING_COMMITMENT_SECTION,
  morningCommitmentCardId,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import {
  bindOrdinaryCommitments,
  distinctDueCommitmentClaims,
  ordinaryRatingRows,
} from './ordinary-morning-commitments.js';
import { prepareScheduledCardRatings } from './scheduled-card-ratings.js';

it('binds the private promise proof to the displayed row, original scope and privacy generation', () => {
  const task = {
    id: randomUUID(),
    agentId: randomUUID(),
    externalEventId: `schedule:${randomUUID()}:morning`,
  };
  const at = new Date('2031-02-04T15:00:00Z');
  const action = {
    id: randomUUID(),
    dueAt: '2031-02-04T20:00:00.000Z',
    expectedUpdatedAt: at.toISOString(),
  };
  const cardId = morningCommitmentCardId(action);
  const item = {
    title: 'Collect the library pass',
    detail: 'Due this afternoon',
    commitmentAction: { ...action, cardId },
  };
  const parts = (row: typeof item) => [
    {
      type: 'data-card',
      data: {
        kind: 'briefing',
        id: `briefing-${task.id}`,
        timeZone: 'UTC',
        sections: [{ type: 'attention', title: MORNING_COMMITMENT_SECTION, items: [row] }],
      },
    },
  ];
  const message = { id: briefingMessageKey(task.id), conversationId: randomUUID(), createdAt: at };
  const proof = ({
    row = item,
    conversationId = message.conversationId,
    occurrence = task.externalEventId,
    revision = 'a'.repeat(64),
    generation = 'first',
  } = {}) => {
    const prepared = prepareScheduledCardRatings(
      'morning-stack',
      task.agentId,
      message.id,
      task.id,
      parts(row),
      at,
      new Map([
        [cardId, { expectedUpdatedAt: action.expectedUpdatedAt, sourceRevision: revision }],
      ]),
    );
    if (!prepared) throw new Error('Missing promise');
    expect(ordinaryRatingRows(prepared.parts, task.id)).toEqual([item.commitmentAction]);
    bindOrdinaryCommitments(
      prepared.binding,
      { ...message, conversationId, parts: prepared.parts },
      { ...task, externalEventId: occurrence },
      generation,
    );
    expect(JSON.stringify(prepared.parts)).not.toContain('ordinaryCommitmentProof');
    expect(JSON.stringify(prepared.binding)).not.toContain(item.title);
    return prepared.binding.cards[0]?.ordinaryCommitmentProof;
  };
  const saved = proof();
  expect(saved).toMatch(/^[a-f0-9]{64}$/);
  expect(proof()).toEqual(saved);
  expect(proof({ row: { ...item, title: 'Another errand' } })).not.toEqual(saved);
  expect(proof({ row: { ...item, detail: 'Another deadline' } })).not.toEqual(saved);
  expect(proof({ generation: 'after-erasure' })).not.toEqual(saved);
  expect(proof({ occurrence: `${task.externalEventId}-next` })).not.toEqual(saved);
  expect(proof({ conversationId: randomUUID() })).not.toEqual(saved);
  expect(proof({ revision: 'b'.repeat(64) })).not.toEqual(saved);
});

it('counts a shared Pulse and Morning promise once without masking a conflicting kind', () => {
  const id = randomUUID();
  const key = (day: number) => commitmentDueMomentKey(id, new Date(Date.UTC(2031, 1, day)));
  const morning = { kind: 'commitment-due', momentKey: key(4), hasSavedNotice: true };
  const recordOnly = { ...morning, hasSavedNotice: false };
  const other = { ...morning, kind: 'bill-due' };
  const changed = { ...morning, momentKey: key(5) };
  expect(
    distinctDueCommitmentClaims([recordOnly, morning, { ...morning }, other, changed]),
  ).toEqual([morning, other, changed]);
  expect(distinctDueCommitmentClaims([morning, recordOnly])).toEqual([morning]);
  expect(distinctDueCommitmentClaims([recordOnly])).toEqual([recordOnly]);
});
