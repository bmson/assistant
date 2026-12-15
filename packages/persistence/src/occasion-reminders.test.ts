import { expect, it, vi } from 'vitest';
import {
  alreadyPublishedShippingToday,
  type BirthdayReminder,
  weeklyBirthdayShippingItem,
  weeklyBirthdayShippingReceipt,
} from './occasion-reminders.js';

it('requires the exact owner-local catch-up receipt and saved shipping deadline', async () => {
  const agent = 'synthetic-owner';
  const zone = 'America/Los_Angeles';
  const due: BirthdayReminder = {
    key: 'birthday:2031-03-24:ship',
    stage: 'ship',
    contactId: 'contact',
    contactName: 'Fixture Contact',
    occasionId: 'birthday',
    occurrence: '2031-03-24',
    due: '2031-03-10',
  };
  const item = weeklyBirthdayShippingItem(due.contactName, due);
  const receipt = {
    name: weeklyBirthdayShippingReceipt(agent, item.key),
    cursor: 'c7570618-89dc-444b-9cd9-8eb1d0f98c7f',
    updatedAt: new Date('2031-03-10T14:00:00Z'),
  };
  const saved = (row = item, owner = agent) => ({
    id: receipt.cursor,
    taskId: 'weekly',
    createdAt: receipt.updatedAt,
    role: 'assistant',
    origin: 'assistant',
    parts: [
      {
        type: 'data-card',
        data: {
          id: `weekly-review-v1:${owner}:${due.due}`,
          kind: 'briefing',
          review: 'weekly',
          timeZone: zone,
          sections: [{ type: 'upcoming', title: 'Birthday shipping', items: [row] }],
        },
      },
    ],
  });
  const read = vi.fn(async () => receipt);
  const reopen = vi.fn(async (): Promise<ReturnType<typeof saved> | undefined> => saved());
  const check = (source = due) => alreadyPublishedShippingToday(agent, source, zone, read, reopen);
  expect(await check({ ...due, stage: 'prepare' })).toBe(false);
  expect(await check({ ...due, due: '2031-03-11' })).toBe(false);
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ ...receipt, updatedAt: new Date('2031-03-10T01:00:00Z') });
  expect(await check()).toBe(false);
  read.mockResolvedValueOnce({
    ...receipt,
    name: weeklyBirthdayShippingReceipt('another-owner', item.key),
  });
  expect(await check()).toBe(false);
  read.mockResolvedValueOnce({ ...receipt, cursor: 'unusable' });
  expect(await check()).toBe(false);
  expect(reopen).not.toHaveBeenCalled();

  for (const value of [
    undefined,
    saved(item, 'another-owner'),
    { ...saved(), id: 'wrong-message' },
    { ...saved(), createdAt: new Date(+receipt.updatedAt - 1) },
    saved({ ...item, title: 'Changed' }),
    saved({ ...item, source: { ...item.source, occasionId: 'different' } }),
    saved({ ...item, source: { ...item.source, occurrence: '2032-03-24' } }),
    saved({ ...item, source: { ...item.source, due: '2031-03-11' } }),
    saved({ ...item, source: { ...item.source, key: 'incorrect' } }),
  ]) {
    reopen.mockResolvedValueOnce(value);
    expect(await check()).toBe(false);
  }
  expect(await check()).toBe(true);
  expect(read).toHaveBeenLastCalledWith(receipt.name);
  expect(reopen).toHaveBeenLastCalledWith(receipt.cursor);
});
