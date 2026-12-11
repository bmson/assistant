import { commitmentReminderOperationId, commitmentSnoozeOperationId } from '@assistant/persistence';
import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authed, saved, current, decide } = vi.hoisted(() => ({
  authed: vi.fn(),
  saved: vi.fn(),
  current: vi.fn(),
  decide: vi.fn(),
}));
vi.mock('@assistant/config', () => ({ loadConfig: () => ({ PERSISTENCE_DRIVER: 'firestore' }) }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authed,
  resolveAuthenticatedInstallationOwner: async () => ({ ok: true, ownerId: 'owner' }),
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({
  savedOwnerAssistantMessageParts: saved,
  hasCurrentCommitmentDueOccurrence: current,
  getCommitmentReminderService: () => ({ decide }),
}));

const conversationId = '00000000-0000-4000-8000-000000000001';
const messageId = 'briefing:00000000-0000-4000-8000-000000000002';
const binding = {
  id: '00000000-0000-4000-8000-000000000003',
  dueAt: '2037-05-03T19:00:00.000Z',
  expectedUpdatedAt: '2037-05-02T19:00:00.000Z',
};
const cardId = `evening-commitment:${binding.id}:2037-05-03`;
const card = {
  type: 'data-card',
  data: {
    kind: 'proactive-alert',
    category: 'commitment',
    id: cardId,
    dueAt: binding.dueAt,
    commitmentAction: binding,
  },
};
const url = `http://localhost/api/mobile/v1/chat/commitment-card?${new URLSearchParams({ conversationId, messageId, cardId })}`;
const post = (payload = {}) =>
  new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
  saved.mockResolvedValue([card]);
  current.mockResolvedValue(true);
});

it('reads the same receipt after an exact saved card is resolved or replayed', async () => {
  expect(await (await GET(new Request(url))).json()).toEqual({ status: 'active', canSnooze: true });
  expect(saved).toHaveBeenCalledWith('owner', conversationId, messageId);
  expect(current).toHaveBeenCalledWith({ agentId: 'owner', ...binding });
  const decision = { ...binding, operationId: commitmentReminderOperationId('owner', binding) };
  const receipt = { ...decision, status: 'resolved', resolvedAt: '2037-05-03T12:00:00.000Z' };
  decide.mockResolvedValue(receipt);
  for (const response of [await POST(post()), await POST(post()), await GET(new Request(url))]) {
    expect(await response.json()).toEqual({ status: 'done', receipt });
  }
  expect(decide.mock.calls).toEqual([
    ['resolve-reminder', decision, false],
    [
      'snooze-reminder',
      { ...binding, operationId: commitmentSnoozeOperationId('owner', binding) },
      false,
    ],
    ['resolve-reminder', decision, true],
    ['resolve-reminder', decision, true],
    ['resolve-reminder', decision, false],
  ]);
});

it('replays a lock-screen Snooze from the saved card without advancing the occurrence', async () => {
  const decision = { ...binding, operationId: commitmentSnoozeOperationId('owner', binding) };
  const receipt = { ...decision, status: 'snoozed', snoozedUntil: '2037-05-03T13:00:00.000Z' };
  decide.mockImplementation(async (action) => (action === 'snooze-reminder' ? receipt : null));
  current.mockResolvedValue(false);
  for (const response of [await GET(new Request(url)), await POST(post({ action: 'snooze' }))]) {
    expect(await response.json()).toEqual({ status: 'snoozed', receipt });
  }
  expect(decide).toHaveBeenCalledWith('snooze-reminder', decision, false);
  expect(decide).toHaveBeenCalledWith('snooze-reminder', decision, true);
  expect((await POST(post())).status).toBe(404);
  expect((await POST(post({ action: 'reschedule' }))).status).toBe(400);
});

it('rejects unauthorized, missing, ambiguous and stale targets and client-supplied versions', async () => {
  authed.mockResolvedValueOnce(false);
  expect((await POST(post())).status).toBe(401);
  expect((await POST(post({ expectedUpdatedAt: binding.expectedUpdatedAt }))).status).toBe(400);
  saved.mockResolvedValueOnce([]).mockResolvedValueOnce([card, card]);
  expect((await POST(post())).status).toBe(404);
  expect((await POST(post())).status).toBe(404);
  expect(decide).not.toHaveBeenCalled();
  current.mockResolvedValue(false);
  expect((await GET(new Request(url))).status).toBe(404);
  expect((await POST(post())).status).toBe(404);
});
