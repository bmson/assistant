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
function target(family: 'evening' | 'morning') {
  const occurrence = family === 'morning' ? Date.parse(binding.dueAt) : '2037-05-03';
  const cardId = `${family}-commitment:${binding.id}:${occurrence}`;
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
  return { card, cardId, url, post };
}

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
  current.mockResolvedValue(true);
});

it.each(['evening', 'morning'] as const)(
  'reopens an exact saved %s Done receipt',
  async (family) => {
    const { card, url, post } = target(family);
    saved.mockResolvedValue([card]);
    expect(await (await GET(new Request(url))).json()).toEqual({
      status: 'active',
      canSnooze: true,
    });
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
  },
);

it.each(['evening', 'morning'] as const)(
  'replays a saved %s Snooze without advancing the occurrence',
  async (family) => {
    const { card, url, post } = target(family);
    saved.mockResolvedValue([card]);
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
  },
);

it('rejects unauthorized, missing, ambiguous and stale targets and client-supplied versions', async () => {
  const { card, url, post } = target('morning');
  saved.mockResolvedValue([card]);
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

it('rejects a Morning commitment with a different due time or outside the owned saved message', async () => {
  const { card, cardId, url } = target('morning');
  saved.mockImplementation(async (owner, conversation, message) =>
    owner === 'owner' && conversation === conversationId && message === messageId ? [card] : [],
  );

  const foreign = new URL(url);
  foreign.searchParams.set('conversationId', '00000000-0000-4000-8000-000000000004');
  expect((await GET(new Request(foreign))).status).toBe(404);
  expect(saved).toHaveBeenCalledWith(
    'owner',
    foreign.searchParams.get('conversationId'),
    messageId,
  );

  const neighbor = new URL(url);
  neighbor.searchParams.set(
    'cardId',
    cardId.replace(binding.id, '00000000-0000-4000-8000-000000000005'),
  );
  expect((await GET(new Request(neighbor))).status).toBe(404);

  const changedDueAt = '2037-05-03T20:00:00.000Z';
  saved.mockResolvedValueOnce([
    {
      ...card,
      data: {
        ...card.data,
        dueAt: changedDueAt,
        commitmentAction: { ...binding, dueAt: changedDueAt },
      },
    },
  ]);
  expect((await GET(new Request(url))).status).toBe(404);
  expect(decide).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();
});
