import type { Db, messages as messageTable } from '@assistant/db';
import type {
  ApplicationChatHydrationState,
  ApplicationChatPersistence,
} from '@assistant/persistence';
import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import {
  type ChatHistoryStage,
  collapseRuntimeMessageDuplicates,
  getChatConversationView,
  hydrateChatApprovals,
  listChatHistory,
} from './chat.js';

type MessageRow = typeof messageTable.$inferSelect;

function row(id: string, text: string, parts: unknown[], createdAt: string): MessageRow {
  return {
    id,
    conversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    role: 'assistant',
    parts,
    text,
    origin: 'assistant',
    channelMessageId: null,
    clientId: null,
    clientDeliveredAt: null,
    clientDeliveredBy: null,
    embedding: null,
    embeddingSpaceKey: null,
    hiddenAt: null,
    appendSequence: '00000000000000000001',
    createdAt: new Date(createdAt),
  };
}

function hydrationStore(state: Partial<ApplicationChatHydrationState> = {}) {
  const getHydrationState = vi.fn().mockResolvedValue({
    approvals: [],
    taskApprovals: [],
    budgetTasks: [],
    suggestions: [],
    ...state,
  });
  const resolveAgent = vi.fn().mockResolvedValue({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'Assistant',
    email: 'assistant@example.invalid',
    calendarId: null,
    phoneE164: null,
    avatarUrl: null,
    signature: '',
    timezone: 'UTC',
    locale: 'en',
    workspacePrefix: 'assistant',
    browserProfilePath: null,
    credentialRefs: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  return {
    getHydrationState,
    resolveAgent,
    store: {
      kind: 'application-chat-persistence',
      getHydrationState,
      resolveAgent,
    } as unknown as ApplicationChatPersistence,
  };
}

describe('notification chat read', () => {
  it('opens only the committed reminder occurrence and keeps the polling cursor', async () => {
    const messageId = '00000000-0000-4000-8000-000000000041';
    const siblingId = '00000000-0000-4000-8000-000000000042';
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const saved = row(messageId, 'Return the library books', [], '2026-12-01T09:00:00Z');
    saved.parts = [
      {
        type: 'data-card',
        data: {
          kind: 'proactive-alert',
          category: 'commitment',
          id: `reminder-fired:${saved.taskId}`,
        },
      },
    ];
    const sibling = row(siblingId, 'Unrelated newer row', [], '2026-12-02T09:00:00Z');
    const { store } = hydrationStore();
    const listMessagesByIds = vi.fn().mockResolvedValue([saved]);
    Object.assign(store, {
      getConversation: vi.fn().mockResolvedValue({ id: saved.conversationId, isPrimary: false }),
      markConversationRead: vi.fn(),
      listMessages: vi.fn().mockResolvedValue({ messages: [sibling], hasMore: true }),
      listMessagesByIds,
      countActiveTasks: vi.fn().mockResolvedValue(0),
      listEnabledModels: vi.fn().mockResolvedValue([]),
    });
    const target = {
      kind: 'reminder' as const,
      messageId,
      agentId,
      conversationId: saved.conversationId,
    };
    const baseline = await getChatConversationView(store, saved.conversationId, {});
    const open = () =>
      getChatConversationView(store, saved.conversationId, { savedMessageTarget: target });
    const opened = await open();
    expect(opened?.notificationMessageId).toBe(messageId);
    expect(opened?.messages.map((message) => message.id)).toEqual([messageId, siblingId]);
    expect(opened?.cursor).toBe(baseline?.cursor);
    expect(await open()).toEqual(opened);
    listMessagesByIds.mockResolvedValueOnce([sibling]).mockResolvedValueOnce([]);
    expect(await open()).toBeNull();
    expect(await open()).toBeNull();
    expect(
      await getChatConversationView(store, saved.conversationId, {
        savedMessageTarget: { ...target, agentId: 'other-owner' },
      }),
    ).toBeNull();
  });

  it('opens a stopped-watch notice only with the committed marker in the owner chat', async () => {
    const messageId = '00000000-0000-4000-8000-000000000041';
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const text = 'The fictional rehearsal watch stopped.';
    const saved = {
      ...row(messageId, text, [{ type: 'text', text }], '2026-12-01T09:00:00Z'),
      channelMessageId: 'web-watch-stopped:00000000-0000-4000-8000-000000000043',
    };
    const { store } = hydrationStore();
    const listMessagesByIds = vi.fn().mockResolvedValue([saved]);
    Object.assign(store, {
      getConversation: vi.fn().mockResolvedValue({ id: saved.conversationId, isPrimary: false }),
      markConversationRead: vi.fn(),
      listMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
      listMessagesByIds,
      countActiveTasks: vi.fn().mockResolvedValue(0),
      listEnabledModels: vi.fn().mockResolvedValue([]),
    });
    const target = {
      kind: 'web-watch-stopped' as const,
      agentId,
      conversationId: saved.conversationId,
      messageId,
    };
    const open = (savedMessageTarget = target) =>
      getChatConversationView(store, saved.conversationId, { savedMessageTarget });
    expect((await open())?.notificationMessageId).toBe(messageId);
    expect(await open({ ...target, agentId: 'other-owner' })).toBeNull();
    listMessagesByIds
      .mockResolvedValueOnce([{ ...saved, channelMessageId: 'web-watch-stopped:invalid' }])
      .mockResolvedValueOnce([{ ...saved, parts: [{ type: 'text', text: 'Different notice' }] }])
      .mockResolvedValueOnce([]);
    expect(await open()).toBeNull();
    expect(await open()).toBeNull();
    expect(await open()).toBeNull();
  });

  it.each([
    ['answer-ready', 'task-final:', ''],
    ['mission-report', 'mission:', ':review'],
    ['application-notice', 'application-confirmation-notice:', ':review'],
  ] as const)(
    'opens the saved %s only for the exact publishing task',
    async (kind, prefix, suffix) => {
      const messageId = '00000000-0000-4000-8000-000000000041';
      const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const text = 'A fictional update is ready.';
      const saved = row(messageId, text, [{ type: 'text', text }], '2026-12-01T09:00:00Z');
      saved.channelMessageId = `${prefix}${saved.taskId}${suffix}`;

      const { store } = hydrationStore();
      const listMessagesByIds = vi.fn().mockResolvedValue([saved]);
      Object.assign(store, {
        getConversation: vi.fn().mockResolvedValue({ id: saved.conversationId, isPrimary: false }),
        markConversationRead: vi.fn(),
        listMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
        listMessagesByIds,
        countActiveTasks: vi.fn().mockResolvedValue(0),
        listEnabledModels: vi.fn().mockResolvedValue([]),
      });
      const open = () =>
        getChatConversationView(store, saved.conversationId, {
          savedMessageTarget: { kind, messageId, agentId, conversationId: saved.conversationId },
        });
      const opened = await open();
      expect(opened?.notificationMessageId).toBe(messageId);
      expect(opened?.messages.map(({ id, parts }) => ({ id, parts }))).toEqual([
        { id: messageId, parts: [{ type: 'text', text }] },
      ]);

      listMessagesByIds
        .mockResolvedValueOnce([{ ...saved, taskId: '00000000-0000-4000-8000-000000000042' }])
        .mockResolvedValueOnce([{ ...saved, channelMessageId: `${prefix}$row.taskId${suffix}` }])
        .mockResolvedValueOnce([]);
      expect(await open()).toBeNull();
      expect(await open()).toBeNull();
      expect(await open()).toBeNull();
    },
  );

  it.each(['forwarded-mail', 'graph-curiosity'] as const)(
    'reopens the exact %s message beyond the current page',
    async (kind) => {
      const messageId = '00000000-0000-4000-8000-000000000041';
      const sibling = row(
        '00000000-0000-4000-8000-000000000042',
        'A newer message',
        [],
        '2026-12-02T09:00:00Z',
      );
      const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const forwarded = kind === 'forwarded-mail';
      const text = forwarded
        ? 'A forwarded library notice'
        : 'Would you like to remember the library hours?';
      const parts = [{ type: 'text', text }];
      const saved: MessageRow = {
        ...row(messageId, text, parts, '2026-12-01T09:00:00Z'),
        role: forwarded ? 'user' : 'assistant',
        channelMessageId: forwarded ? 'gmail:synthetic-forward' : null,
        parts: forwarded
          ? parts
          : [...parts, { type: 'data-curiosity-notice', data: { id: messageId } }],
      };
      const { store } = hydrationStore();
      const listMessagesByIds = vi.fn().mockResolvedValue([saved]);
      const markConversationRead = vi.fn();
      Object.assign(store, {
        getConversation: vi.fn().mockResolvedValue({ id: saved.conversationId, isPrimary: false }),
        markConversationRead,
        listMessages: vi.fn().mockResolvedValue({ messages: [sibling], hasMore: true }),
        listMessagesByIds,
        countActiveTasks: vi.fn().mockResolvedValue(0),
        listEnabledModels: vi.fn().mockResolvedValue([]),
      });
      const target = { kind, agentId, conversationId: saved.conversationId, messageId };
      const open = (savedMessageTarget = target) =>
        getChatConversationView(store, saved.conversationId, { savedMessageTarget });
      const baseline = await getChatConversationView(store, saved.conversationId, {});
      const opened = await open();
      expect(opened?.notificationMessageId).toBe(messageId);
      expect(opened?.notificationMessageOutsideWindow).toBe(true);
      expect(opened?.messages.map(({ id }) => id)).toEqual([messageId, sibling.id]);
      expect(opened?.messages[0]).toMatchObject({
        role: saved.role,
        parts: expect.arrayContaining(parts),
      });
      expect(opened?.cursor).toBe(baseline?.cursor);
      expect(listMessagesByIds).toHaveBeenCalledWith(agentId, saved.conversationId, [messageId]);
      expect(await open()).toEqual(opened);

      listMessagesByIds.mockClear();
      markConversationRead.mockClear();
      expect(await open({ ...target, agentId: 'foreign-owner' })).toBeNull();
      expect(listMessagesByIds).not.toHaveBeenCalled();
      const wrongSource = forwarded
        ? { ...saved, channelMessageId: 'sms:fixture' }
        : {
            ...saved,
            parts: [...parts, { type: 'data-curiosity-notice', data: { id: sibling.id } }],
          };
      listMessagesByIds
        .mockResolvedValueOnce([sibling])
        .mockResolvedValueOnce([wrongSource])
        .mockResolvedValueOnce([{ ...saved, role: forwarded ? 'assistant' : 'user' }])
        .mockResolvedValueOnce([]);
      for (let attempt = 0; attempt < 4; attempt++) expect(await open()).toBeNull();
      expect(markConversationRead).not.toHaveBeenCalled();
    },
  );

  it('does not open a gift-only briefing after its private suggestion becomes unavailable', async () => {
    const messageId = '00000000-0000-4000-8000-000000000041';
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const saved = row(
      messageId,
      '',
      [
        { type: 'data-card', data: { kind: 'briefing', id: 'fixture-briefing', sections: [] } },
        {
          type: 'data-birthday-gift-idea',
          data: {
            contactId: '00000000-0000-4000-8000-000000000043',
            occasionId: '00000000-0000-4000-8000-000000000044',
            memoryId: '00000000-0000-4000-8000-000000000045',
            birthday: '2026-12-05',
            due: '2026-12-01',
            contentHash: 'a'.repeat(64),
          },
        },
      ],
      '2026-12-01T09:00:00Z',
    );
    const sibling = row(
      '00000000-0000-4000-8000-000000000042',
      'Unrelated newer row',
      [],
      '2026-12-02T09:00:00Z',
    );
    const { store } = hydrationStore();
    Object.assign(store, {
      getConversation: vi.fn().mockResolvedValue({ id: saved.conversationId, isPrimary: false }),
      markConversationRead: vi.fn(),
      listMessages: vi.fn().mockResolvedValue({ messages: [sibling], hasMore: true }),
      listMessagesByIds: vi.fn().mockResolvedValue([saved]),
      resolveBirthdayGift: vi
        .fn()
        .mockResolvedValueOnce({ name: 'Alex', idea: 'A red notebook', timeZone: 'UTC' })
        .mockResolvedValueOnce(null),
      countActiveTasks: vi.fn().mockResolvedValue(0),
      listEnabledModels: vi.fn().mockResolvedValue([]),
    });
    const open = () =>
      getChatConversationView(store, saved.conversationId, {
        savedMessageTarget: {
          kind: 'briefing',
          messageId,
          agentId,
          conversationId: saved.conversationId,
        },
      });
    expect((await open())?.notificationMessageId).toBe(messageId);
    expect(await open()).toBeNull();
  });

  it.each([
    { category: 'email', cardId: 'mail-action:fictional-library', commitmentKey: undefined },
    {
      category: 'commitment',
      cardId: 'commitment-due:fixture',
      commitmentKey: 'commitment-due:fixture',
    },
    {
      category: 'email',
      cardId: 'delivery-today:gmail:fixture',
      commitmentKey: undefined,
      shipmentCardId: 'delivery-today:gmail:fixture',
    },
  ])(
    'opens a saved $category card beyond the latest page with the normal cursor',
    async ({ category, cardId, commitmentKey, shipmentCardId }) => {
      const targetId = (shipmentCardId ? 'briefing:' : '') + '00000000-0000-4000-8000-000000000041';
      const siblingId = '00000000-0000-4000-8000-000000000042';
      const conversationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const target = row(
        targetId,
        'Return library books',
        [
          {
            type: 'data-card',
            data: {
              kind: 'proactive-alert',
              category,
              id: cardId,
              title: 'Return library books',
            },
          },
        ],
        '2026-11-09T01:00:00Z',
      );
      const sibling = row(siblingId, 'Confirm garden club date', [], '2026-11-10T02:00:00Z');
      const { store, resolveAgent } = hydrationStore();
      const agentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      resolveAgent.mockResolvedValue({ id: agentId, name: 'Assistant', timezone: 'UTC' });
      const listMessagesByIds = vi.fn().mockResolvedValueOnce([target]).mockResolvedValueOnce([]);
      Object.assign(store, {
        getConversation: vi.fn().mockResolvedValue({ id: conversationId, isPrimary: false }),
        markConversationRead: vi.fn().mockResolvedValue(undefined),
        listMessages: vi.fn().mockResolvedValue({ messages: [sibling], hasMore: true }),
        listMessagesByIds,
        countActiveTasks: vi.fn().mockResolvedValue(0),
        listEnabledModels: vi.fn().mockResolvedValue([]),
      });

      const baseline = await getChatConversationView(store, conversationId, {});
      const anchored = await getChatConversationView(store, conversationId, {
        messageId: targetId,
        commitmentKey,
        shipmentCardId,
      });
      const stale = await getChatConversationView(store, conversationId, {
        messageId: targetId,
        commitmentKey,
        shipmentCardId,
      });
      expect(listMessagesByIds.mock.calls).toEqual([
        [agentId, conversationId, [targetId]],
        [agentId, conversationId, [targetId]],
      ]);
      expect(anchored?.messages.map((message) => message.id)).toEqual([targetId, siblingId]);
      expect(anchored?.notificationMessageOutsideWindow).toBe(true);
      expect(anchored?.cursor).toBe(baseline?.cursor);
      if (commitmentKey) {
        expect(stale).toBeNull();
        expect(anchored?.notificationCommitmentKey).toBe(commitmentKey);
      } else if (shipmentCardId) {
        expect(stale).toBeNull();
      } else {
        expect(stale?.messages.map((message) => message.id)).toEqual([siblingId]);
      }
      expect(stale?.notificationMessageOutsideWindow).toBeUndefined();
    },
  );
});

describe('hydrateChatApprovals', () => {
  it('hydrates custom approval parts with one batched query', async () => {
    const fixture = hydrationStore({
      approvals: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          summary: 'Send the email',
          status: 'approved',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
          payload: { to: ['owner@example.com'], subject: 'Trip details' },
        },
      ],
    });
    const messages = [
      {
        id: 'message-1',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Please review this.' },
          {
            type: 'approval',
            approvalId: '11111111-1111-4111-8111-111111111111',
            shortCode: 'A1',
            summary: 'Send the email',
          },
        ] as unknown as UIMessage['parts'],
      },
    ] satisfies UIMessage[];

    const hydrated = await hydrateChatApprovals(fixture.store, messages);

    expect(hydrated[0]?.parts).toMatchObject([
      { type: 'text' },
      {
        type: 'approval',
        status: 'approved',
        details: [
          { label: 'To', value: 'owner@example.com' },
          { label: 'Subject', value: 'Trip details' },
        ],
      },
    ]);
    expect(fixture.getHydrationState).toHaveBeenCalledOnce();
  });

  it('does not query when no message has actionable parts', async () => {
    const fixture = hydrationStore();
    const messages = [
      { id: 'message-1', role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] },
    ] satisfies UIMessage[];
    await expect(hydrateChatApprovals(fixture.store, messages)).resolves.toBe(messages);
    expect(fixture.getHydrationState).not.toHaveBeenCalled();
  });

  it('renders a stale pending approval as expired', async () => {
    const fixture = hydrationStore({
      approvals: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          summary: 'Send the email',
          status: 'pending',
          expiresAt: new Date('2026-07-22T17:59:59.000Z'),
          payload: {},
        },
      ],
    });
    const messages = [
      {
        id: 'message-1',
        role: 'assistant',
        parts: [
          {
            type: 'approval',
            approvalId: '11111111-1111-4111-8111-111111111111',
            shortCode: 'A1',
            summary: 'Send the email',
          },
        ] as unknown as UIMessage['parts'],
      },
    ] satisfies UIMessage[];
    const hydrated = await hydrateChatApprovals(
      fixture.store,
      messages,
      new Date('2026-07-22T18:00:00.000Z'),
    );
    expect(hydrated[0]?.parts).toMatchObject([{ type: 'approval', status: 'expired' }]);
  });

  it('hydrates a budget request from the current task cap', async () => {
    const fixture = hydrationStore({
      budgetTasks: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          status: 'pending',
          budgetUsdLimit: '0.5000',
        },
      ],
    });
    const messages = [
      {
        id: 'message-1',
        role: 'assistant',
        parts: [
          {
            type: 'budget-request',
            taskId: '33333333-3333-4333-8333-333333333333',
            proposedBudgetUsd: 0.5,
          },
        ] as unknown as UIMessage['parts'],
      },
    ] satisfies UIMessage[];
    const hydrated = await hydrateChatApprovals(fixture.store, messages);
    expect(hydrated[0]?.parts).toMatchObject([{ type: 'budget-request', status: 'approved' }]);
  });

  it('settles an approval summary once the approvals it names are answered', async () => {
    // The summary card has no status of its own, so before this it kept
    // reporting the count frozen in at write time — "1 action is waiting for
    // review" long after the owner had declined it.
    const fixture = hydrationStore({
      approvals: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          summary: 'Email the cafe',
          status: 'denied',
          payload: {},
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
        },
      ],
    });

    const hydrated = await hydrateChatApprovals(fixture.store, [
      {
        id: 'message-1',
        role: 'assistant',
        parts: [
          {
            type: 'approval-summary',
            purpose: 'Find an open cafe nearby',
            approvalCount: 1,
            approvalIds: ['11111111-1111-4111-8111-111111111111'],
          },
        ] as unknown as UIMessage['parts'],
      },
    ] satisfies UIMessage[]);

    expect(hydrated[0]?.parts).toMatchObject([
      {
        type: 'approval-summary',
        pendingCount: 0,
        outcomes: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            summary: 'Email the cafe',
            status: 'denied',
          },
        ],
      },
    ]);
  });

  it('resolves a summary written before it carried ids through its own task', async () => {
    const fixture = hydrationStore({
      taskApprovals: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          summary: 'Email the cafe',
          status: 'pending',
          expiresAt: new Date('2027-01-01T00:00:00.000Z'),
          payload: {},
        },
      ],
    });

    const hydrated = await hydrateChatApprovals(fixture.store, [
      {
        id: 'message-1',
        role: 'assistant',
        metadata: {
          createdAt: '2026-08-26T08:00:00.000Z',
          taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
        parts: [
          { type: 'approval-summary', purpose: 'Find an open cafe nearby', approvalCount: 1 },
        ] as unknown as UIMessage['parts'],
      },
    ] as unknown as UIMessage[]);

    expect(hydrated[0]?.parts).toMatchObject([{ type: 'approval-summary', pendingCount: 1 }]);
  });

  it('leaves a summary alone when there is nothing to resolve it against', async () => {
    const fixture = hydrationStore();
    const parts = [
      { type: 'approval-summary', purpose: 'Find an open cafe nearby', approvalCount: 2 },
    ] as unknown as UIMessage['parts'];

    const hydrated = await hydrateChatApprovals(fixture.store, [
      { id: 'message-1', role: 'assistant', parts } satisfies UIMessage,
    ]);

    expect(hydrated[0]?.parts).toEqual(parts);
    expect(fixture.getHydrationState).not.toHaveBeenCalled();
  });

  /**
   * Both the web card and the native one render straight from this shape, so
   * it is pinned as it reaches the wire: an unset `acceptedTaskId` is absent,
   * not null.
   */
  it('hydrates suggestion parts with their live status and accepted task', async () => {
    const now = new Date('2026-09-18T12:00:00.000Z');
    const later = new Date('2026-09-25T12:00:00.000Z');
    const id = (n: number) => `5555555${n}-5555-4555-8555-555555555555`;
    const fixture = hydrationStore({
      suggestions: [
        {
          id: id(1),
          status: 'accepted',
          expiresAt: later,
          origin: 'heartbeat',
          proposedAction: 'Do 1',
          snoozedUntil: null,
          acceptedTaskId: '66666666-6666-4666-8666-666666666666',
          acceptedTaskStatus: 'done',
          acceptedTaskProgress: 'The alert needs no reply.',
          acceptedTaskConversationId: null,
        },
        {
          id: id(2),
          status: 'snoozed',
          expiresAt: later,
          origin: 'heartbeat',
          proposedAction: 'Do 2',
          snoozedUntil: new Date('2026-09-19T12:00:00.000Z'),
          acceptedTaskId: null,
        },
        // A snooze whose time has come re-opens the card.
        {
          id: id(3),
          status: 'snoozed',
          expiresAt: later,
          origin: 'heartbeat',
          proposedAction: 'Do 3',
          snoozedUntil: new Date('2026-09-18T11:00:00.000Z'),
          acceptedTaskId: null,
        },
        {
          id: id(4),
          status: 'pending',
          expiresAt: now,
          origin: 'heartbeat',
          proposedAction: 'Do 4',
          snoozedUntil: null,
          acceptedTaskId: null,
        },
      ],
    });
    const suggestion = (n: number) => ({
      type: 'suggestion',
      suggestionId: id(n),
      summary: `Noticed ${n}`,
      proposedAction: `Do ${n}`,
    });

    const hydrated = await hydrateChatApprovals(
      fixture.store,
      [
        {
          id: 'message-1',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Morning.' },
            ...[1, 2, 3, 4, 5].map(suggestion),
          ] as unknown as UIMessage['parts'],
        },
      ] satisfies UIMessage[],
      now,
    );

    expect(fixture.getHydrationState).toHaveBeenCalledTimes(1);
    expect(JSON.parse(JSON.stringify(hydrated[0]?.parts))).toEqual([
      { type: 'text', text: 'Morning.' },
      {
        ...suggestion(1),
        status: 'accepted',
        acceptedTaskId: '66666666-6666-4666-8666-666666666666',
        acceptedTaskStatus: 'done',
        acceptedTaskSummary: 'The alert needs no reply.',
      },
      { ...suggestion(2), status: 'snoozed', snoozedUntil: '2026-09-19T12:00:00.000Z' },
      { ...suggestion(3), status: 'pending', snoozedUntil: '2026-09-18T11:00:00.000Z' },
      { ...suggestion(4), status: 'expired' },
      { ...suggestion(5), status: 'missing' },
    ]);
  });
});

describe('listChatHistory optional stage observation', () => {
  function persistence(overrides: Partial<ApplicationChatPersistence> = {}) {
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    return {
      kind: 'application-chat-persistence',
      resolveAgent: vi.fn().mockResolvedValue({ id: agentId }),
      listConversations: vi.fn().mockResolvedValue({
        conversations: [{ id: 'conversation-1', agentId }],
        hasMore: false,
        nextCursor: null,
      }),
      countConversations: vi.fn((_agentId: string, archived: boolean) =>
        Promise.resolve(archived ? 2 : 3),
      ),
      listActiveConversationIds: vi.fn().mockResolvedValue(['conversation-1']),
      ...overrides,
    } as unknown as ApplicationChatPersistence;
  }

  it('reports fixed phases and ignores observer errors without changing history results', async () => {
    const store = persistence();
    const phases: ChatHistoryStage[] = [];
    const result = await listChatHistory(store, false, (phase) => {
      phases.push(phase);
      if (phase === 'conversations_started') throw new Error('private observer failure');
    });

    expect(result).toMatchObject({
      conversations: [{ id: 'conversation-1' }],
      archivedCount: 2,
      totalInScope: 3,
      activeConversationIds: ['conversation-1'],
    });
    expect(phases).toEqual(
      expect.arrayContaining([
        'agent_started',
        'agent_completed',
        'conversations_started',
        'conversations_completed',
        'archived_count_started',
        'archived_count_completed',
        'scope_count_started',
        'scope_count_completed',
        'active_ids_started',
        'active_ids_completed',
      ]),
    );
  });

  it('preserves the original persistence error while reporting a fixed failed phase', async () => {
    const failure = new Error('synthetic list failure');
    const store = persistence({
      listConversations: vi.fn().mockRejectedValue(failure),
    });
    const phases: ChatHistoryStage[] = [];

    await expect(
      listChatHistory(store, false, (phase) => {
        phases.push(phase);
      }),
    ).rejects.toBe(failure);
    expect(phases).toContain('conversations_failed');
  });

  it('preserves synchronous agent failures without an observer', async () => {
    const failure = new Error('synthetic synchronous agent failure');
    const store = persistence({
      resolveAgent: vi.fn(() => {
        throw failure;
      }),
    });

    await expect(listChatHistory(store, false)).rejects.toBe(failure);
    expect(store.resolveAgent).toHaveBeenCalledOnce();
    expect(store.listConversations).not.toHaveBeenCalled();
    expect(store.countConversations).not.toHaveBeenCalled();
    expect(store.listActiveConversationIds).not.toHaveBeenCalled();
  });

  it('forwards the optional PostgreSQL stage observer without changing the original failure', async () => {
    const failure = new Error('synthetic owner lookup failure');
    let queryIndex = 0;
    const db = {
      select: vi.fn(() => {
        queryIndex += 1;
        const query = {
          from: vi.fn(),
          limit: vi.fn().mockRejectedValue(failure),
        };
        query.from.mockReturnValue(query);
        return query;
      }),
    } as unknown as Db;
    const operationStages: ChatHistoryStage[] = [];
    const postgresStages: ChatHistoryStage[] = [];

    await expect(
      listChatHistory(
        db,
        false,
        (stage) => operationStages.push(stage),
        (stage) => postgresStages.push(stage),
      ),
    ).rejects.toBe(failure);

    expect(operationStages).toEqual(['agent_started', 'agent_failed']);
    expect(postgresStages).toEqual(['owner_assertion_call_started', 'owner_assertion_call_threw']);
    expect(db.select).toHaveBeenCalledOnce();
    expect(queryIndex).toBe(1);
  });

  it('does not send PostgreSQL observer callbacks to an existing persistence store', async () => {
    const store = persistence();
    const postgresStages: string[] = [];

    await expect(
      listChatHistory(store, false, undefined, (stage) => postgresStages.push(stage)),
    ).resolves.toMatchObject({
      conversations: [{ id: 'conversation-1' }],
      archivedCount: 2,
      totalInScope: 3,
      activeConversationIds: ['conversation-1'],
    });
    expect(postgresStages).toEqual([]);
  });

  it('does not start sibling reads after a synchronous no-observer query failure', async () => {
    const failure = new Error('synthetic synchronous list failure');
    const store = persistence({
      listConversations: vi.fn(() => {
        throw failure;
      }),
    });

    await expect(listChatHistory(store, false)).rejects.toBe(failure);
    expect(store.listConversations).toHaveBeenCalledOnce();
    expect(store.countConversations).not.toHaveBeenCalled();
    expect(store.listActiveConversationIds).not.toHaveBeenCalled();
  });
});

describe('collapseRuntimeMessageDuplicates', () => {
  it('keeps only the newest structured approval summary when a dashboard notification retries', () => {
    const first = row(
      '11111111-1111-4111-8111-111111111111',
      'Approval needed to continue: Find an open cafe nearby\n2 actions are waiting for review in Approvals.',
      [
        { type: 'text', text: 'Approval needed to continue: Find an open cafe nearby' },
        { type: 'approval-summary', purpose: 'Find an open cafe nearby', approvalCount: 2 },
      ],
      '2026-08-26T08:00:00.000Z',
    );
    const retry = row(
      '22222222-2222-4222-8222-222222222222',
      'Approval needed to continue: Find an open cafe nearby\n2 actions are waiting for review in Approvals.',
      [
        { type: 'text', text: 'Approval needed to continue: Find an open cafe nearby' },
        { type: 'approval-summary', purpose: 'Find an open cafe nearby', approvalCount: 2 },
      ],
      '2026-08-26T08:00:00.010Z',
    );

    expect(collapseRuntimeMessageDuplicates([first, retry]).map((message) => message.id)).toEqual([
      retry.id,
    ]);
  });

  it('drops the dashboard approval nudge when the same task has its real card', () => {
    const card = row(
      '11111111-1111-4111-8111-111111111111',
      'This needs your approval before I act: A7',
      [
        { type: 'text', text: 'This needs your approval before I act: A7' },
        { type: 'approval', approvalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      ],
      '2026-08-26T08:00:00.000Z',
    );
    const nudge = row(
      '22222222-2222-4222-8222-222222222222',
      'Something needs your approval:\nA7: Search the web',
      [{ type: 'text', text: 'Something needs your approval:\nA7: Search the web' }],
      '2026-08-26T08:00:00.010Z',
    );

    expect(collapseRuntimeMessageDuplicates([card, nudge]).map((message) => message.id)).toEqual([
      card.id,
    ]);
  });

  it('keeps one structured, current needs-attention state for a task', () => {
    const first = row(
      '33333333-3333-4333-8333-333333333333',
      "I couldn't complete this after repeated attempts and stopped. Last error: 2302 tokens",
      [
        {
          type: 'text',
          text: "I couldn't complete this after repeated attempts and stopped. Last error: 2302 tokens",
        },
        { type: 'notice', notice: 'needs-attention' },
      ],
      '2026-08-26T08:01:00.000Z',
    );
    const mirror = row(
      '44444444-4444-4444-8444-444444444444',
      first.text,
      [{ type: 'text', text: first.text }],
      '2026-08-26T08:01:00.010Z',
    );
    const latest = row(
      '55555555-5555-4555-8555-555555555555',
      "I couldn't complete this after repeated attempts and stopped. Last error: 2277 tokens",
      [
        {
          type: 'text',
          text: "I couldn't complete this after repeated attempts and stopped. Last error: 2277 tokens",
        },
        { type: 'notice', notice: 'needs-attention' },
      ],
      '2026-08-26T09:00:00.000Z',
    );

    expect(
      collapseRuntimeMessageDuplicates([first, mirror, latest]).map((message) => message.id),
    ).toEqual([latest.id]);
  });

  it('does not collapse ordinary repeated conversation', () => {
    const first = row(
      '66666666-6666-4666-8666-666666666666',
      'Still here.',
      [{ type: 'text', text: 'Still here.' }],
      '2026-08-26T08:00:00.000Z',
    );
    const second = row(
      '77777777-7777-4777-8777-777777777777',
      'Still here.',
      [{ type: 'text', text: 'Still here.' }],
      '2026-08-26T08:01:00.000Z',
    );

    expect(collapseRuntimeMessageDuplicates([first, second])).toHaveLength(2);
  });
});

describe('standing approval offers in chat', () => {
  it.each(['pending', 'approved', 'expired'])(
    'derives the offer from current tool data only while %s',
    async (status) => {
      const id = '11111111-1111-4111-8111-111111111111';
      const fixture = hydrationStore({
        approvals: [
          {
            id,
            taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            summary: 'Send text',
            status,
            toolName: 'sms.send',
            payload: { to: '+14155550199' },
            expiresAt: new Date('2099-01-01T00:00:00Z'),
          },
        ],
      });
      const messages = [
        {
          id: 'm1',
          role: 'assistant',
          parts: [
            {
              type: 'approval',
              approvalId: id,
              rememberLabel: 'stale or fabricated offer',
            },
          ],
        },
      ] as unknown as UIMessage[];
      const hydrated = await hydrateChatApprovals(fixture.store, messages);
      expect(hydrated[0]?.parts[0]).toMatchObject({
        rememberLabel:
          status === 'pending' ? 'Approve and allow future texts to +14155550199' : null,
      });
    },
  );
});
