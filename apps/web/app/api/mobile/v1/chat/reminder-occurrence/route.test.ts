import { reminderOccurrenceOperation } from '@assistant/persistence';
import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authed, read, decide, state, config } = vi.hoisted(() => ({
  authed: vi.fn(),
  read: vi.fn(),
  decide: vi.fn(),
  state: vi.fn(),
  config: vi.fn(),
}));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authed,
  resolveAuthenticatedInstallationOwner: async () => ({ ok: true, ownerId: 'owner' }),
  mobileJson: (value: unknown, opts?: ResponseInit) => Response.json(value, opts),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@assistant/config', () => ({ loadConfig: config }));
vi.mock('@/lib/server', () => ({ getFirestoreInstallationStore: () => ({}) }));
vi.mock('@assistant/firestore', () => ({
  firestoreReminderOccurrenceActions: () => ({ read, decide, state }),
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
const cardId = 'reminder-fired:00000000-0000-4000-8000-000000000003';
const post = (payload: unknown, selectedCard?: string) =>
  POST(
    new Request(endpoint + params + (selectedCard ? `&cardId=${selectedCard}` : ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
  config.mockReturnValue({ RESTORE_REHEARSAL: false, ASSISTANT_RELEASE_WRITES_PAUSED: false });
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

it('uses the exact Chat card and the same operation as the notification', async () => {
  const wakeAt = '2026-12-20T16:00:00.000Z';
  const saved = { status: 'snoozed', wakeAt };
  state.mockResolvedValue(saved);
  decide.mockResolvedValue({ ...mutation, wakeAt });
  const response = await post({ decision: 'snooze' }, cardId);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ state: saved, writesPaused: false, confirmed: true });
  expect(decide).toHaveBeenCalledExactlyOnceWith({ ...target, cardId }, mutation);
  expect(await (await GET(new Request(`${endpoint}${params}&cardId=${cardId}`))).json()).toEqual({
    state: saved,
    writesPaused: false,
    confirmed: false,
  });
  expect(state).toHaveBeenLastCalledWith({ ...target, cardId });
});

it('reopens a fired follow-up and uses its original Done operation', async () => {
  const identity = { ...target, cardId };
  const operationId = reminderOccurrenceOperation(identity, 'done');
  const receipt = { operationId, decision: 'done', wakeAt: null };
  const chat = new Request(`${endpoint}${params}&cardId=${cardId}`);
  state.mockResolvedValue({ status: 'done-only' });
  expect(await (await GET(chat)).json()).toEqual({
    state: { status: 'done-only' },
    writesPaused: false,
    confirmed: false,
  });

  decide.mockResolvedValue(receipt);
  state.mockResolvedValue({ status: 'done' });
  expect(await (await post({ decision: 'done' }, cardId)).json()).toEqual({
    state: { status: 'done' },
    writesPaused: false,
    confirmed: true,
  });
  expect(decide).toHaveBeenCalledExactlyOnceWith(identity, { operationId, decision: 'done' });
  expect(await (await GET(chat)).json()).toEqual({
    state: { status: 'done' },
    writesPaused: false,
    confirmed: false,
  });
  expect(state).toHaveBeenLastCalledWith(identity);
  read.mockResolvedValue(receipt);
  expect(
    await (await GET(new Request(`${endpoint}${params}&operationId=${operationId}`))).json(),
  ).toEqual(receipt);
});

it('protects Chat writes during a pause and rejects unchecked card requests', async () => {
  config.mockReturnValue({ RESTORE_REHEARSAL: false, ASSISTANT_RELEASE_WRITES_PAUSED: true });
  state.mockResolvedValue({ status: 'open' });
  expect(await (await post({ decision: 'done' }, cardId)).json()).toEqual({
    state: { status: 'open' },
    writesPaused: true,
    confirmed: false,
  });
  expect(decide).not.toHaveBeenCalled();
  expect((await post({ decision: 'done' }, 'neighboring-card')).status).toBe(400);
  expect((await post({ ...mutation }, cardId)).status).toBe(400);
  expect(state).toHaveBeenCalledTimes(1);
});
