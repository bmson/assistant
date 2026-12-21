import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { briefingMessageKey, DAILY_BRIEFING } from './briefing.js';
import { briefingCostPublication, savedScheduledCardClaims } from './proactive-publishing-costs.js';
import { scheduledSuggestionKinds } from './pulse-plan-review-dismissals.js';
import { morningSuggestionKinds } from './suggestions.js';

it('requires verified Morning proposal keys even when a saved alert claims the same ID', () => {
  const taskId = randomUUID();
  const agentId = randomUUID();
  const messageId = briefingMessageKey(taskId);
  const kinds = [...morningSuggestionKinds, ...Object.keys(scheduledSuggestionKinds)];
  const keys = kinds.map((kind) => `${kind}:${randomUUID()}`);
  const calendar = `morning-calendar:${'a'.repeat(64)}`;
  const publication = briefingCostPublication(
    {
      id: messageId,
      channelMessageId: messageId,
      taskId,
      role: 'assistant',
      origin: 'assistant',
      hiddenAt: null,
      parts: [
        {
          type: 'data-card',
          data: {
            kind: 'briefing',
            id: `briefing-${taskId}`,
            timeZone: 'UTC',
            morningStackCount: 1,
          },
        },
        {
          type: 'data-card',
          data: {
            kind: 'proactive-alert',
            id: calendar,
            category: 'calendar',
            title: 'Studio visit',
          },
        },
        ...keys.map((id) => ({
          type: 'data-card',
          data: { kind: 'proactive-alert', id },
        })),
      ],
    },
    {
      id: taskId,
      agentId,
      createdAt: new Date('2032-12-20T08:00:00Z'),
      type: 'scheduled',
      trust: 'assistant',
      status: 'done',
      parentTaskId: null,
      externalEventId: null,
      trigger: {
        source: 'schedule',
        payload: { job: 'briefing.compose', schedule: DAILY_BRIEFING, scheduleId: randomUUID() },
      },
    },
    agentId,
  );
  if (!publication) throw new Error('Expected a scheduled Morning publication');
  expect(publication.cardKeys).toEqual([calendar]);
  const claimed = { ...publication, cardKeys: keys, attempts: [], events: [] };
  expect(savedScheduledCardClaims([claimed])).toEqual([]);
  const verified = { ...claimed, verifiedMorningProposals: keys };
  expect(savedScheduledCardClaims([verified])).toEqual(
    kinds.map((kind, i) => ({ kind, momentKey: keys[i], hasSavedNotice: true })),
  );
  expect(savedScheduledCardClaims([{ ...verified, messageId: randomUUID() }])).toEqual([]);
  expect(savedScheduledCardClaims([{ ...verified, taskId: randomUUID() }])).toEqual([]);
  expect(savedScheduledCardClaims([{ ...verified, kind: 'evening-look-ahead' }])).toEqual([]);
  const raw = [`household-handoff:${'0'.repeat(64)}`, 'birthday-gift-plan:malformed'];
  expect(
    savedScheduledCardClaims([{ ...verified, cardKeys: raw, verifiedMorningProposals: raw }]),
  ).toEqual([]);
});
