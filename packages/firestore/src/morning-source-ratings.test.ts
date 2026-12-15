import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  type MorningSourceRatingProof,
  savedMorningSourceRatingRows,
} from './morning-source-ratings.js';
import { prepareScheduledCardRatings } from './scheduled-card-ratings.js';

const deliveryIds = Array.from({ length: 32 }, (_, i) => `delivery-today:gmail:package-${i}`);
const invitation = 'rsvp-pending:first:family';
const taskId = randomUUID();
const due = new Date('2031-02-04T08:00:00Z');
const proofs = new Map<string, MorningSourceRatingProof>();
for (const [index, momentKey] of deliveryIds.entries()) {
  proofs.set(momentKey, {
    kind: 'delivery-today',
    delivery: {
      momentKey,
      signalId: index.toString(16).padStart(64, '0'),
      ingestId: randomUUID(),
      deliveryDate: '2031-02-04',
      shipmentReference: `package-${index}`,
    },
  });
}
proofs.set(invitation, {
  kind: 'rsvp-pending',
  signalId: 'a'.repeat(64),
  slot: { previous: new Date('2031-02-03T08:00:00Z'), due, timeZone: 'UTC' },
});

function publish(ids: string[]) {
  const parts = [
    {
      type: 'data-card',
      data: {
        kind: 'briefing',
        id: `briefing-${taskId}`,
        timeZone: 'UTC',
        sections: [
          {
            type: 'upcoming',
            title: 'Other deliveries today',
            items: ids.map((publishedMomentKey) => ({ title: 'Package', publishedMomentKey })),
          },
          {
            type: 'attention',
            title: 'RSVP reminders',
            items: [{ title: 'Invitation', publishedMomentKey: invitation }],
          },
        ],
      },
    },
  ];
  const prepared = prepareScheduledCardRatings(
    'morning-stack',
    randomUUID(),
    randomUUID(),
    taskId,
    parts,
    due,
    undefined,
    proofs,
  );
  if (!prepared) throw new Error('Missing scheduled ratings');
  const keys = savedMorningSourceRatingRows(prepared.parts, taskId).map(({ cardId }) => cardId);
  expect(keys).toEqual(prepared.binding.cards.map(({ cardId }) => cardId));
  return keys;
}

it('retains shorter sections and fills the remaining client slots in a long section', () => {
  expect(publish(deliveryIds)).toEqual([invitation, ...deliveryIds.slice(0, 27)]);
});

it('skips duplicates and missing proofs without consuming feedback slots', () => {
  const ids = ['delivery-today:gmail:missing', ...deliveryIds.slice(0, 2), ...deliveryIds];
  expect(publish(ids)).toEqual([invitation, ...deliveryIds.slice(2, 29)]);
});
