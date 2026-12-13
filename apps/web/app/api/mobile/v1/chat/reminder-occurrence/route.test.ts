import { reminderOccurrenceOperation } from '@assistant/persistence';
import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authed, read, decide } = vi.hoisted(() => ({
  authed: vi.fn(),
  read: vi.fn(),
  decide: vi.fn(),
}));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authed,
  resolveAuthenticatedInstallationOwner: async () => ({ ok: true, ownerId: 'owner' }),
  mobileJson: (value: unknown, opts?: ResponseInit) => Response.json(value, opts),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({ getFirestoreInstallationStore: () => ({}) }));
vi.mock('@assistant/firestore', () => ({
  firestoreReminderOccurrenceActions: () => ({ read, decide }),
}));

const target = {
  agentId: 'owner',
  conversationId: '00000000-0000-4000-8000-000000000001',
  messageId: '00000000-0000-4000-8000-000000000002',
};
const params = new URLSearchParams({
  conversationId: target.conversationId,
  messageId: target.messageId,
});
const endpoint = 'http://localhost/api/mobile/v1/chat/reminder-occurrence?';
const operationId = reminderOccurrenceOperation(target, 'snooze');
const mutation = { decision: 'snooze', operationId };
const post = (payload: unknown) =>
  POST(
    new Request(endpoint + params, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
});

it('returns the same exact owner receipt over the authenticated decision and recovery paths', async () => {
  const receipt = { ...mutation, wakeAt: '2026-12-20T16:00:00.000Z' };
  decide.mockResolvedValue(receipt);
  read.mockResolvedValue(receipt);
  expect(await (await post(mutation)).json()).toEqual(receipt);
  expect(
    await (await GET(new Request(`${endpoint}${params}&operationId=${operationId}`))).json(),
  ).toEqual(receipt);
  expect(decide).toHaveBeenCalledExactlyOnceWith(target, mutation);
  expect(read).toHaveBeenCalledExactlyOnceWith(target, operationId);
});

it('rejects unsigned, forged and wrong-action requests before mutating a record', async () => {
  authed.mockResolvedValueOnce(false);
  expect((await post(mutation)).status).toBe(401);
  expect((await post({ ...mutation, agentId: 'other-owner' })).status).toBe(400);
  expect((await post({ ...mutation, decision: 'done' })).status).toBe(404);
  expect(
    (
      await post({
        ...mutation,
        operationId: reminderOccurrenceOperation({ ...target, agentId: 'other-owner' }, 'snooze'),
      })
    ).status,
  ).toBe(404);
  expect(decide).not.toHaveBeenCalled();
});
