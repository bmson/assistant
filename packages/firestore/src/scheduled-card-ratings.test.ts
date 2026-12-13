import { morningCommitmentCardId } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { prepareScheduledCardRatings } from './scheduled-card-ratings.js';

it('issues separate ordinary-row and News receipts through one Morning envelope', () => {
  const taskId = '40d70cba-a79c-4d4c-ba1b-62fda185a8bd';
  const agentId = '14c87eb5-c80b-4206-9f7b-3559b0f87d2a';
  const dueAt = '2030-01-01T19:00:00.000Z';
  const now = new Date('2030-01-01T12:00:00.000Z');
  const row = {
    id: '3a0b57df-60d0-4504-b030-3255faf356af',
    dueAt,
    expectedUpdatedAt: now.toISOString(),
  };
  const cardId = morningCommitmentCardId(row);
  const commitment = {
    title: 'Return the studio pass',
    commitmentAction: { ...row, cardId },
  };
  const card = {
    type: 'data-card',
    data: {
      id: `briefing-${taskId}`,
      kind: 'briefing',
      timeZone: 'UTC',
      morningStackCount: 0,
      sections: [
        { type: 'attention', title: 'Commitments to follow through', items: [commitment] },
        {
          type: 'news',
          title: 'Personal news',
          items: [
            {
              title: 'Library opens a new branch',
              url: null,
              reason: { kind: 'topic', value: 'Libraries' },
            },
          ],
        },
      ],
    },
  };
  const sourceRevision = '0'.repeat(64);
  const prepare = (parts: unknown[], expectedUpdatedAt: string) =>
    prepareScheduledCardRatings(
      'morning-stack',
      agentId,
      `briefing:${taskId}`,
      taskId,
      parts,
      now,
      new Map([[cardId, { expectedUpdatedAt, sourceRevision }]]),
    );
  const selected = prepare([card], row.expectedUpdatedAt);
  expect(selected?.binding.cards).toEqual([
    expect.objectContaining({ cardId: `news-digest:${taskId}`, revision: 0 }),
    expect.objectContaining({ cardId, revision: 0, ordinaryCommitmentRevision: sourceRevision }),
  ]);
  expect(selected?.parts).toEqual([
    {
      ...card,
      data: {
        ...card.data,
        newsDigestRatingId: `news-digest:${taskId}`,
        ordinaryCommitmentRatingIds: [cardId],
      },
    },
  ]);
  expect(prepare([card], dueAt)?.binding.cards.map((rating) => rating.cardId)).toEqual([
    `news-digest:${taskId}`,
  ]);
  const duplicate = { type: 'data-card', data: { id: cardId, kind: 'proactive-alert' } };
  expect(
    prepare([card, duplicate], row.expectedUpdatedAt)?.binding.cards.map((rating) => rating.cardId),
  ).toEqual([`news-digest:${taskId}`]);
});
