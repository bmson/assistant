import {
  type NotificationOutboxLeg,
  type NotificationOutboxRepository,
  notificationDeliveryKey,
  pulseNoticeMessageId,
  WATCHDOG_OUTAGE_TEXT,
} from '@assistant/persistence';
import { AmbiguousApnsDeliveryError, type ApnsClient } from '@assistant/tools/modules/push';
import { describe, expect, it, vi } from 'vitest';
import {
  drainPushNotificationOutbox,
  notifyApprovalsByPush,
  notifyOwnerByPush,
  type PushChannelDeps,
} from './channel.js';

const conversationId = '00000000-0000-4000-8000-000000000001';
const taskId = '00000000-0000-4000-8000-000000000002';
const messageId = '00000000-0000-4000-8000-000000000003';

function channel() {
  const send = vi
    .fn<ApnsClient['send']>()
    .mockResolvedValue({ ok: true, apnsId: 'fictional-push' });
  const rows = new Map<string, NotificationOutboxLeg>();
  let next = 0;
  const notificationOutbox: NotificationOutboxRepository = {
    kind: 'notification-outbox-repository',
    async prepare(input) {
      const key = `${input.deliveryKey}:${input.legKey}`;
      const current = [...rows.values()].find(
        (row) => row.deliveryKey === input.deliveryKey && row.legKey === input.legKey,
      );
      if (current) return current;
      const row: NotificationOutboxLeg = {
        id: `outbox-${++next}`,
        agentId: input.agentId,
        deliveryKey: input.deliveryKey,
        legKey: input.legKey,
        adapter: input.adapter,
        status: 'pending',
        destination: input.destination,
        payload: input.payload,
        attempts: 0,
        retryable: false,
        availableAt: input.now,
        leaseToken: null,
        leaseUntil: null,
        providerMessageId: null,
        result: null,
        finishedAt: null,
        createdAt: input.now,
        updatedAt: input.now,
      };
      rows.set(key, row);
      return row;
    },
    async claim(input) {
      const row = [...rows.values()].find((candidate) => candidate.id === input.legId);
      if (
        !row ||
        row.availableAt > input.now ||
        (row.status !== 'pending' && !(row.status === 'failed' && row.retryable))
      )
        return null;
      const claimed = {
        ...row,
        status: 'sending' as const,
        attempts: row.attempts + 1,
        leaseToken: `lease-${row.id}-${row.attempts + 1}`,
        leaseUntil: new Date(input.now.getTime() + input.leaseMs),
      };
      for (const [key, value] of rows) if (value.id === row.id) rows.set(key, claimed);
      return claimed;
    },
    async complete(input) {
      for (const [key, row] of rows) {
        if (row.id !== input.legId || row.leaseToken !== input.leaseToken) continue;
        rows.set(key, {
          ...row,
          status: input.status,
          retryable: input.status === 'failed' && input.retryable === true,
          availableAt: input.retryAt ?? input.now,
          leaseToken: null,
          leaseUntil: null,
          providerMessageId: input.providerMessageId ?? null,
          result: input.result ?? null,
          finishedAt: input.now,
        });
        return true;
      }
      return false;
    },
    async pending() {
      return [...rows.values()].filter((row) => row.status === 'pending' || row.retryable);
    },
    async recoverExpired() {
      return 0;
    },
  };
  return {
    send,
    rows,
    deps: {
      apns: { configured: () => true, send } as unknown as ApnsClient,
      devices: {
        listActive: async () => [{ token: 'synthetic', environment: 'sandbox' as const }],
        invalidate: async () => {},
      },
      notificationOutbox,
      admitAnswerReady: vi
        .fn<NonNullable<PushChannelDeps['admitAnswerReady']>>()
        .mockResolvedValue({ deliver: true }),
      isWatchdogEpisodeActive: vi.fn(async (_owner: string, _key: string) => true),
      admitWatchdog: vi
        .fn<NonNullable<PushChannelDeps['admitWatchdog']>>()
        .mockResolvedValue({ deliver: true }),
      owner: async () => ({ id: 'owner', name: 'Ada' }),
    },
  };
}

describe('push navigation identity', () => {
  it('rejects a leave-by notice without an exact ambient saved Chat destination before queueing', async () => {
    const { deps, send, rows } = channel();
    const input = {
      purpose: 'leave-by' as const,
      urgency: 'ambient' as const,
      text: 'Time to leave.',
      deliveryKey: notificationDeliveryKey('leave-by-push', 'synthetic'),
      conversationId,
      savedMessageTarget: {
        kind: 'pulse-review' as const,
        agentId: 'owner',
        conversationId,
        messageId,
      },
    };
    for (const invalid of [
      { ...input, savedMessageTarget: undefined },
      { ...input, taskId },
      { ...input, urgency: 'interrupt' as const },
    ]) {
      const result = await notifyOwnerByPush(deps, invalid);
      expect(result.legs).toEqual([
        { channel: 'push', status: 'skipped', reason: 'leave-trip-destination-invalid' },
      ]);
    }
    expect(rows.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('retains the owner and actual conversation without changing the notification category', async () => {
    const { deps, send } = channel();
    const delivery = await notifyOwnerByPush(deps, {
      text: 'Your flight changed.',
      conversationId,
      taskId,
    });
    expect(delivery.legs).toEqual([{ channel: 'push', status: 'delivered' }]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_UPDATE',
        data: { route: 'chat', agentId: 'owner', conversationId, taskId },
      }),
    );
  });

  it('offers Resolve only for a revision-bound commitment target and emits a stable operation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T18:00:00.000Z'));
    try {
      const { deps, send } = channel();
      const target = {
        agentId: 'owner',
        messageId,
        commitmentId: taskId,
        dueAt: '2026-12-20T20:30:00.000Z',
        expectedUpdatedAt: '2026-12-20T19:00:00.000Z',
      };
      const input = { conversationId, text: 'Return library books', pulseCommitmentTarget: target };
      await notifyOwnerByPush(deps, input);
      await notifyOwnerByPush(deps, { ...input, deliveryKey: 'fixture-reconstruction' });
      const first = send.mock.calls[0]?.[0];
      expect(first).toMatchObject({
        category: 'ASSISTANT_COMMITMENT_SNOOZABLE',
        data: {
          agentId: target.agentId,
          conversationId,
          commitmentMessageId: messageId,
          commitmentId: taskId,
          commitmentDueAt: target.dueAt,
          commitmentExpectedUpdatedAt: target.expectedUpdatedAt,
          commitmentOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          commitmentSnoozeOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        },
      });
      expect(send.mock.calls[1]?.[0].data).toEqual(first?.data);
      await notifyOwnerByPush(deps, {
        ...input,
        deliveryKey: 'legacy-open',
        pulseCommitmentTarget: { ...target, expectedUpdatedAt: undefined },
      });
      expect(send.mock.lastCall?.[0]).toMatchObject({
        category: 'ASSISTANT_UPDATE',
        data: { commitmentMessageId: messageId },
      });
      expect(send.mock.lastCall?.[0].data?.commitmentOperationId).toBeUndefined();
      await notifyOwnerByPush(deps, {
        ...input,
        deliveryKey: 'foreign',
        pulseCommitmentTarget: { ...target, agentId: 'foreign' },
      });
      expect(send).toHaveBeenCalledTimes(3);
      expect(first?.data?.commitmentSnoozeOperationId).not.toBe(first?.data?.commitmentOperationId);

      // A retry after the safe window closes keeps ordinary Open and Resolve.
      send.mockResolvedValueOnce({
        ok: false,
        unregistered: false,
        status: 503,
        reason: 'fixture',
      });
      await notifyOwnerByPush(deps, { ...input, deliveryKey: 'retry-across-snooze-cutoff' });
      expect(send.mock.lastCall?.[0].category).toBe('ASSISTANT_COMMITMENT_SNOOZABLE');
      vi.setSystemTime(new Date('2026-12-20T19:30:00.000Z'));
      await drainPushNotificationOutbox(deps);
      expect(send.mock.lastCall?.[0]).toMatchObject({
        category: 'ASSISTANT_COMMITMENT',
        data: { commitmentMessageId: messageId },
      });
      expect(send.mock.lastCall?.[0].data?.commitmentSnoozeOperationId).toBeUndefined();
      await notifyOwnerByPush(deps, { ...input, deliveryKey: 'exact-cutoff' });
      expect(send.mock.lastCall?.[0].category).toBe('ASSISTANT_COMMITMENT');
      expect(send.mock.lastCall?.[0].data?.commitmentSnoozeOperationId).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds shipment actions to the saved briefing with separate stable operation identities', async () => {
    const { deps, send } = channel();
    const shipmentTarget = {
      agentId: 'owner',
      messageId: `briefing:${messageId}`,
      cardId: 'delivery-today:gmail:synthetic',
    };
    const input = { text: 'Briefing: 1 calendar conflict.', conversationId, shipmentTarget };
    await notifyOwnerByPush(deps, input);
    await notifyOwnerByPush(deps, { ...input, deliveryKey: 'reconstructed-fixture-key' });
    const [first, second] = send.mock.calls.map(([request]) => request);
    expect(first).toMatchObject({
      title: 'Ada',
      body: 'Delivery today. Briefing: 1 calendar conflict.',
      category: 'ASSISTANT_SHIPMENT',
      data: {
        route: 'chat',
        agentId: 'owner',
        conversationId,
        shipmentMessageId: shipmentTarget.messageId,
        shipmentCardId: shipmentTarget.cardId,
      },
    });
    expect(first?.data).toEqual(second?.data);
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/;
    expect(first?.data?.snoozeOperationId).toMatch(uuid);
    expect(first?.data?.doneOperationId).toMatch(uuid);
    expect(first?.data?.snoozeOperationId).not.toBe(first?.data?.doneOperationId);

    await notifyOwnerByPush(deps, {
      ...input,
      deliveryKey: 'wrong-owner-fixture-key',
      shipmentTarget: { ...shipmentTarget, agentId: 'foreign' },
    });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_UPDATE',
        body: 'Briefing: 1 calendar conflict.',
        data: { route: 'chat', agentId: 'owner', conversationId },
      }),
    );
  });

  it('uses a generic conflict push title for new alerts and retries until overlap start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const now = Date.parse('2027-02-10T15:00:00Z');
      const cutoffAt = now + 60_000;
      vi.setSystemTime(now);
      const { deps: base, send, rows } = channel();
      const deps = { ...base, admitAmbientSleepWindow: async () => ({ deliver: true }) };
      const agentId = '00000000-0000-4000-8000-000000000004';
      const privateOwnerName = 'Fictional Owner Q7';
      deps.owner = async () => ({ id: agentId, name: privateOwnerName });
      const cardId = `calendar-conflict:${'a'.repeat(64)}`;
      const messageId = pulseNoticeMessageId(agentId, cardId);
      const input = {
        urgency: 'ambient' as const,
        deliveryKey: notificationDeliveryKey('pulse-notice', cardId),
        text: 'Two Calendar invitations you accepted overlap. Review them in Calendar.',
        conversationId,
        savedMessageTarget: {
          kind: 'pulse-review' as const,
          agentId,
          conversationId,
          messageId,
          calendarConflict: { cardId, cutoffAt },
        },
      };
      const retryableRejection = {
        ok: false as const,
        status: 503,
        unregistered: false,
        reason: 'FixtureBusy',
      };
      const data = {
        route: 'chat',
        agentId,
        conversationId,
        messageId,
        messageKind: 'pulse-review',
      };
      const payload = {
        title: 'Assistant',
        body: input.text,
        category: 'ASSISTANT_PULSE_REVIEW',
        data,
        urgency: 'ambient',
        calendarConflictCutoffAt: cutoffAt,
      };
      const request = {
        title: payload.title,
        body: payload.body,
        category: payload.category,
        data,
        token: 'synthetic',
        environment: 'sandbox',
        retryBeforeDispatch: false,
        expiresAt: 0,
      };

      send.mockResolvedValueOnce(retryableRejection);
      await notifyOwnerByPush(deps, input);
      expect(send).toHaveBeenNthCalledWith(1, request);
      const [saved] = rows;
      if (!saved) throw new Error('Missing conflict push outbox leg');
      const [key, row] = saved;
      expect(row.payload).toEqual(payload);

      // Simulate an existing retry row written before titles were made generic.
      rows.set(key, { ...row, payload: { ...payload, title: privateOwnerName } });
      send.mockResolvedValueOnce(retryableRejection);
      vi.setSystemTime(now + 30_000);
      expect(await drainPushNotificationOutbox(deps)).toBe(1);
      expect(send).toHaveBeenNthCalledWith(2, request);

      vi.setSystemTime(cutoffAt);
      expect(await drainPushNotificationOutbox(deps)).toBe(1);
      expect(rows.get(key)).toMatchObject({ status: 'skipped', retryable: false });
      expect(send).toHaveBeenCalledTimes(2);
      expect((await notifyOwnerByPush(deps, input)).legs).toEqual([
        {
          channel: 'push',
          status: 'skipped',
          reason: 'calendar-conflict-target-invalid-or-expired',
        },
      ]);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers stable invoice Snooze only for the exact saved Pulse invoice target', async () => {
    const { deps, send } = channel();
    const agentId = '00000000-0000-4000-8000-000000000004';
    deps.owner = async () => ({ id: agentId, name: 'Ada' });
    const cardId = `bill-due:${'a'.repeat(64)}`;
    const savedMessageTarget = {
      kind: 'pulse-review' as const,
      agentId,
      conversationId,
      messageId: pulseNoticeMessageId(agentId, cardId),
      invoiceSnoozeCardId: cardId,
    };
    const input = { text: 'Invoice SYN-104 is due.', conversationId, savedMessageTarget };
    await notifyOwnerByPush(deps, input);
    await notifyOwnerByPush(deps, { ...input, deliveryKey: 'invoice-reconstructed-fixture-key' });
    const [first, second] = send.mock.calls.map(([request]) => request);
    expect(first).toMatchObject({
      category: 'ASSISTANT_INVOICE_SNOOZE',
      data: {
        route: 'chat',
        agentId,
        conversationId,
        messageId: savedMessageTarget.messageId,
        messageKind: 'pulse-review',
        invoiceSnoozeCardId: cardId,
      },
    });
    expect(first?.data).toEqual(second?.data);
    expect(first?.data?.invoiceSnoozeOperationId).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(first?.data).not.toHaveProperty('doneOperationId');
    for (const [index, changed] of [
      { invoiceSnoozeCardId: undefined },
      { invoiceSnoozeCardId: `bill-due:${'b'.repeat(64)}` },
      { invoiceSnoozeCardId: 'delivery-today:gmail:fictional' },
    ].entries()) {
      await notifyOwnerByPush(deps, {
        ...input,
        deliveryKey: `generic-invoice-${index}`,
        savedMessageTarget: { ...savedMessageTarget, ...changed },
      });
      const generic = send.mock.lastCall?.[0];
      expect(generic?.category).toBe('ASSISTANT_PULSE_REVIEW');
      expect(generic?.data?.messageId).toBe(savedMessageTarget.messageId);
      expect(generic?.data).not.toHaveProperty('invoiceSnoozeOperationId');
      expect(generic?.data).not.toHaveProperty('invoiceSnoozeCardId');
    }
    expect(
      (
        await notifyOwnerByPush(deps, {
          ...input,
          deliveryKey: 'foreign-invoice-fixture',
          savedMessageTarget: { ...savedMessageTarget, agentId: taskId },
        })
      ).legs,
    ).toEqual([
      { channel: 'push', status: 'skipped', reason: 'saved-message-destination-invalid' },
    ]);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('preserves the exact Pulse mail destination through a push outbox retry', async () => {
    const { deps, send, rows } = channel();
    send.mockResolvedValueOnce({
      ok: false,
      unregistered: false,
      status: 503,
      reason: 'synthetic rejection',
    });
    const input = {
      text: 'Check the fictional archive reminder.',
      deliveryKey: notificationDeliveryKey('pulse-notice', 'mail-action:local-fixture'),
      conversationId,
      pulseMailTarget: { agentId: 'owner', messageId },
    };

    expect((await notifyOwnerByPush(deps, input)).legs[0]?.status).toBe('failed');
    await drainPushNotificationOutbox(deps, new Date(Date.now() + 60_000));
    expect(send).toHaveBeenCalledTimes(2);
    for (const [alert] of send.mock.calls) {
      expect(alert.category).toBe('ASSISTANT_UPDATE');
      expect(alert.data).toEqual({ route: 'chat', agentId: 'owner', conversationId, messageId });
    }
    expect([...rows.values()].map((row) => row.status)).toEqual(['delivered']);
  });

  it.each([
    { agentId: 'previous-owner', conversationId, messageId },
    { agentId: 'owner', conversationId: '../other-chat', messageId },
    { agentId: 'owner', conversationId, messageId: '../another-card' },
  ])('suppresses invalid Pulse mail destinations (%j)', async (target) => {
    const { deps, send, rows } = channel();
    expect(
      await notifyOwnerByPush(deps, {
        text: 'Fictional Pulse mail notice',
        conversationId: target.conversationId,
        pulseMailTarget: { agentId: target.agentId, messageId: target.messageId },
      }),
    ).toEqual({
      legs: [{ channel: 'push', status: 'skipped', reason: 'pulse-mail-destination-invalid' }],
    });
    expect(send).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it.each([
    { agentId: 'previous-owner', conversationId, messageId },
    { agentId: 'owner', conversationId: taskId, messageId },
    { agentId: 'owner', conversationId, messageId: 'briefing:invalid' },
  ])('suppresses a mismatched saved briefing destination (%j)', async (target) => {
    const { deps, send, rows } = channel();
    expect(
      await notifyOwnerByPush(deps, {
        text: 'Fictional morning briefing',
        conversationId,
        savedMessageTarget: { kind: 'briefing', ...target },
      }),
    ).toEqual({
      legs: [{ channel: 'push', status: 'skipped', reason: 'saved-message-destination-invalid' }],
    });
    expect(send).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('opens the one saved application review task without a decision action', async () => {
    const { deps, send } = channel();
    const input = {
      purpose: 'application-confirmation-review' as const,
      taskId,
      text: 'A fictional confirmation matched two applications. No updates were made.',
    };
    await expect(notifyOwnerByPush(deps, { ...input, taskId: 'invalid' })).resolves.toMatchObject({
      legs: [{ status: 'skipped', reason: 'application-review-destination-invalid' }],
    });
    expect(send).not.toHaveBeenCalled();
    await notifyOwnerByPush(deps, input);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        category: 'ASSISTANT_UPDATE',
        data: { route: 'activity', agentId: 'owner', activityTaskId: taskId, taskId },
      }),
    );
  });

  it('routes a committed reminder through the ordinary update category', async () => {
    const { deps, send } = channel();
    await notifyOwnerByPush(deps, {
      conversationId,
      text: 'Return the library books',
      savedMessageTarget: { kind: 'reminder', agentId: 'owner', conversationId, messageId },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_UPDATE',
        data: {
          route: 'chat',
          agentId: 'owner',
          conversationId,
          messageId,
          messageKind: 'reminder',
        },
      }),
    );
  });

  it('drops paths, URLs and malformed destinations while keeping the legacy main-chat route', async () => {
    for (const invalid of ['../other-owner', 'https://other.example', 'not-an-id', null]) {
      const { deps, send } = channel();
      await notifyOwnerByPush(deps, {
        text: 'Update',
        conversationId: invalid,
        taskId: invalid ?? undefined,
      });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { route: 'chat', agentId: 'owner' },
        }),
      );
    }
  });

  it('scopes approval navigation to the owner without inventing an actionable approval ID', async () => {
    const { deps, send } = channel();
    const delivery = await notifyApprovalsByPush(deps, [
      { taskId, shortCode: 'A7', summary: 'Send the RSVP' },
    ]);
    expect(delivery.legs).toEqual([{ channel: 'push', status: 'delivered' }]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_APPROVAL_REVIEW',
        data: { route: 'approvals', agentId: 'owner' },
      }),
    );
  });

  it('opens a single saved approval for review and keeps a batch on the queue', async () => {
    const approval = {
      taskId,
      approvalId: messageId,
      shortCode: 'A7',
      summary: 'Review the draft',
    };
    const single = channel();
    await notifyApprovalsByPush(single.deps, [approval]);
    expect(single.send).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_APPROVAL_REVIEW',
        data: { route: 'approvals', agentId: 'owner', reviewApprovalId: messageId },
      }),
    );

    const batch = channel();
    await notifyApprovalsByPush(batch.deps, [
      approval,
      { ...approval, approvalId: conversationId, shortCode: 'B8' },
    ]);
    expect(batch.send).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'ASSISTANT_APPROVAL_REVIEW',
        data: { route: 'approvals', agentId: 'owner' },
      }),
    );
  });

  it('reports unavailable push as skipped and provider rejection as failed', async () => {
    const unavailable = channel();
    unavailable.deps.apns = { configured: () => false } as unknown as ApnsClient;
    await expect(notifyOwnerByPush(unavailable.deps, { text: 'Update' })).resolves.toEqual({
      legs: [{ channel: 'push', status: 'skipped', reason: 'not-configured' }],
    });

    const rejected = channel();
    rejected.deps.apns = {
      configured: () => true,
      send: async () => ({ ok: false, status: 503, reason: 'unavailable' }),
    } as unknown as ApnsClient;
    await expect(notifyOwnerByPush(rejected.deps, { text: 'Update' })).resolves.toEqual({
      legs: [{ channel: 'push', status: 'failed', reason: 'provider-rejected' }],
    });

    const ambiguous = channel();
    ambiguous.deps.apns = {
      configured: () => true,
      send: async () => {
        throw new AmbiguousApnsDeliveryError('request outcome is unknown');
      },
    } as unknown as ApnsClient;
    await expect(notifyOwnerByPush(ambiguous.deps, { text: 'Update' })).resolves.toEqual({
      legs: [{ channel: 'push', status: 'unknown', reason: 'provider-outcome-unknown' }],
    });
  });

  it('retries only a definitively failed device leg and preserves its accepted sibling', async () => {
    const { deps, rows } = channel();
    const devices = [
      { token: 'device-a', environment: 'sandbox' as const },
      { token: 'device-b', environment: 'sandbox' as const },
    ];
    deps.devices.listActive = async () => devices;
    const attempts = new Map<string, number>();
    deps.apns = {
      configured: () => true,
      send: async ({ token }: { token: string }) => {
        const next = (attempts.get(token) ?? 0) + 1;
        attempts.set(token, next);
        return token === 'device-b' && next === 1
          ? { ok: false, status: 503, reason: 'synthetic rejection' }
          : { ok: true };
      },
    } as unknown as ApnsClient;
    const input = { deliveryKey: 'test:two-device-notice', text: 'Synthetic notice' };
    const first = await notifyOwnerByPush(deps, input);
    expect(first.legs.map((leg) => leg.status)).toEqual(['delivered', 'failed']);
    expect(attempts).toEqual(
      new Map([
        ['device-a', 1],
        ['device-b', 1],
      ]),
    );
    expect([...rows.values()].map((row) => row.status).sort()).toEqual(['delivered', 'failed']);

    await drainPushNotificationOutbox(deps, new Date(Date.now() + 60_000));
    expect(attempts).toEqual(
      new Map([
        ['device-a', 1],
        ['device-b', 2],
      ]),
    );
    expect([...rows.values()].map((row) => row.status).sort()).toEqual(['delivered', 'delivered']);
  });
});

describe('ambient push retry', () => {
  it('rechecks APNs storage for a watch retry without changing the saved destination', async () => {
    const { deps, send, rows } = channel();
    const admitAmbientSleepWindow = vi
      .fn<NonNullable<PushChannelDeps['admitAmbientSleepWindow']>>()
      .mockResolvedValueOnce({ deliver: true })
      .mockResolvedValue({ deliver: true, avoidProviderStorage: true });
    const push = { ...deps, admitAmbientSleepWindow };
    send.mockResolvedValueOnce({
      ok: false,
      unregistered: false,
      status: 503,
      reason: 'synthetic rejection',
    });
    await notifyOwnerByPush(push, {
      urgency: 'ambient',
      text: 'Synthetic watch changed.',
      savedMessageTarget: { kind: 'topic-watch', agentId: 'owner', conversationId, messageId },
    });
    const [first] = rows.values();
    if (!first) throw new Error('Missing watch outbox leg');
    const original = send.mock.calls[0]?.[0];
    expect(original).toMatchObject({
      data: {
        route: 'chat',
        agentId: 'owner',
        conversationId,
        messageId,
        messageKind: 'topic-watch',
      },
      retryBeforeDispatch: false,
    });
    expect(original).not.toHaveProperty('expiresAt');
    expect(await drainPushNotificationOutbox(push, first.availableAt)).toBe(1);
    expect(send).toHaveBeenNthCalledWith(2, { ...original, expiresAt: 0 });
    expect([...rows.values()][0]).toMatchObject({ status: 'delivered', attempts: 2 });
    expect(first.payload).not.toHaveProperty('avoidProviderStorage');

    await notifyOwnerByPush(push, { urgency: 'interrupt', text: 'Synthetic interruption.' });
    expect(admitAmbientSleepWindow).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.lastCall?.[0]).not.toHaveProperty('expiresAt');
  });

  it.each([false, true])(
    'checks policy immediately before submitting (bedtime crossed: %s)',
    async (crossesBedtime) => {
      const bedtime = new Date('2026-08-25T22:00:00Z');
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-08-25T21:59:30Z') });
      try {
        const { deps, send, rows } = channel();
        const admissions = vi.fn<NonNullable<PushChannelDeps['admitAmbientSleepWindow']>>(
          async (_agentId, now) => {
            if (crossesBedtime && now.getTime() === bedtime.getTime() - 1_000) {
              vi.setSystemTime(bedtime);
            }
            return now >= bedtime ? { deliver: false, reason: 'sleep-window' } : { deliver: true };
          },
        );
        const ambient = { ...deps, admitAmbientSleepWindow: admissions };
        send.mockResolvedValueOnce({
          ok: false,
          unregistered: false,
          status: 503,
          reason: 'synthetic rejection',
        });
        await notifyOwnerByPush(ambient, { urgency: 'ambient', text: 'Synthetic watch changed.' });
        const retryAt = new Date(bedtime.getTime() - 1_000);
        vi.setSystemTime(retryAt);
        expect(await drainPushNotificationOutbox(ambient)).toBe(1);
        expect(admissions).toHaveBeenNthCalledWith(2, 'owner', retryAt);
        if (crossesBedtime) {
          expect(admissions).toHaveBeenNthCalledWith(3, 'owner', bedtime);
          expect(send).toHaveBeenCalledTimes(1);
          expect([...rows.values()][0]).toMatchObject({
            status: 'skipped',
            attempts: 2,
            result: { reason: 'sleep-window' },
          });
        } else {
          expect(admissions).toHaveBeenCalledTimes(2);
          expect(send).toHaveBeenCalledTimes(2);
          expect([...rows.values()][0]).toMatchObject({ status: 'delivered', attempts: 2 });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

const answer = {
  purpose: 'answer-ready' as const,
  deliveryKey: 'task-answer:synthetic',
  conversationId,
  taskId,
  text: 'Private medical information',
};

describe('answer-ready push delivery', () => {
  it('sends generic copy once per device and opens only the source conversation', async () => {
    const { deps, send, rows } = channel();
    await notifyOwnerByPush(deps, answer);
    await notifyOwnerByPush(deps, { ...answer, text: 'Another private answer' });
    const [leg] = rows.values();
    if (!leg) throw new Error('Missing answer-ready outbox leg');
    expect(send).toHaveBeenCalledExactlyOnceWith({
      token: 'synthetic',
      environment: 'sandbox',
      title: 'Assistant',
      body: 'Your reply is ready.',
      category: 'ASSISTANT_UPDATE',
      expiresAt: leg.createdAt.getTime() + 15 * 60_000,
      retryBeforeDispatch: false,
      data: { route: 'chat', agentId: 'owner', conversationId },
    });
    expect(JSON.stringify([...rows.values()])).not.toContain(answer.text);
  });

  it.each([
    { protectedAtAdmission: true, recheck: false },
    { protectedAtAdmission: true, recheck: true },
    { protectedAtAdmission: false, recheck: true },
  ])(
    'prevents storage when either answer-ready admission requests it ($protectedAtAdmission, $recheck)',
    async ({ protectedAtAdmission, recheck }) => {
      const start = new Date('2026-08-25T21:58:59Z');
      vi.useFakeTimers({ toFake: ['Date'], now: start });
      try {
        const { deps, send, rows } = channel();
        deps.admitAnswerReady.mockImplementation(async () => {
          if (recheck) vi.setSystemTime(new Date(+start + 1000));
          return protectedAtAdmission
            ? { deliver: true, avoidProviderStorage: true }
            : { deliver: true };
        });
        const admitAmbientSleepWindow = vi
          .fn<NonNullable<PushChannelDeps['admitAmbientSleepWindow']>>()
          .mockResolvedValue(
            protectedAtAdmission
              ? { deliver: true }
              : { deliver: true, avoidProviderStorage: true },
          );
        await notifyOwnerByPush({ ...deps, admitAmbientSleepWindow }, answer);
        expect(admitAmbientSleepWindow).toHaveBeenCalledTimes(Number(recheck));
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0]).toMatchObject({
          expiresAt: 0,
          retryBeforeDispatch: false,
          data: { route: 'chat', agentId: 'owner', conversationId },
        });
        expect([...rows.values()][0]?.payload).not.toHaveProperty('avoidProviderStorage');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('holds replay after quiet hours and never sends an expired queued answer', async () => {
    for (const delayedMinutes of [1, 15]) {
      const { deps, rows } = channel();
      const reject = vi.fn(async () => ({ ok: false, status: 503 }));
      deps.apns = { configured: () => true, send: reject } as unknown as ApnsClient;
      deps.admitAnswerReady = vi
        .fn<NonNullable<PushChannelDeps['admitAnswerReady']>>()
        .mockResolvedValueOnce({ deliver: true })
        .mockResolvedValue({ deliver: false, reason: 'quiet-hours' });
      await notifyOwnerByPush(deps, answer);
      const [first] = rows.values();
      if (!first) throw new Error('missing outbox leg');
      await drainPushNotificationOutbox(
        deps,
        new Date(first.createdAt.getTime() + delayedMinutes * 60_000),
      );
      expect(reject).toHaveBeenCalledOnce();
      expect([...rows.values()][0]).toMatchObject({
        status: 'skipped',
        result: { reason: delayedMinutes === 15 ? 'answer-ready-expired' : 'quiet-hours' },
      });
    }
  });

  it('does not dispatch if async answer-ready admission crosses the expiry', async () => {
    const start = new Date('2026-12-16T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const { deps, send } = channel();
      deps.admitAnswerReady.mockImplementation(async () => {
        vi.setSystemTime(new Date(+start + 15 * 60_000));
        return { deliver: true, avoidProviderStorage: true };
      });
      const result = await notifyOwnerByPush(
        { ...deps, admitAmbientSleepWindow: async () => ({ deliver: true }) },
        answer,
      );
      expect(send).not.toHaveBeenCalled();
      expect(result.legs).toEqual([
        { channel: 'push', status: 'skipped', reason: 'answer-ready-expired' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a definitive retry sequence after three provider attempts', async () => {
    const { deps, rows } = channel();
    const reject = vi.fn(async () => ({ ok: false, status: 503 }));
    deps.apns = { configured: () => true, send: reject } as unknown as ApnsClient;
    await notifyOwnerByPush(deps, answer);
    const [first] = rows.values();
    if (!first) throw new Error('missing outbox leg');
    for (const minutes of [1, 2, 3]) {
      await drainPushNotificationOutbox(
        deps,
        new Date(first.createdAt.getTime() + minutes * 60_000),
      );
    }
    expect(reject).toHaveBeenCalledTimes(3);
    expect([...rows.values()][0]).toMatchObject({ status: 'failed', retryable: false });
  });
});

const watchdog = {
  purpose: 'watchdog-outage' as const,
  deliveryKey: 'watchdog-outage:1795000000000',
  conversationId,
  taskId,
  text: 'Synthetic private detail',
};

it.each([
  answer,
  watchdog,
  {
    purpose: 'health-canary' as const,
    deliveryKey: 'health-canary:2026-08-25',
    text: 'Synthetic private health finding',
  },
])('rechecks bedtime after the $purpose retry admission', async (input) => {
  const bedtime = new Date('2026-08-25T22:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(bedtime.getTime() - 30_000) });
  try {
    const { deps, send, rows } = channel();
    const admitPurpose = vi
      .fn<NonNullable<PushChannelDeps['admitWatchdog']>>()
      .mockResolvedValueOnce({ deliver: true })
      .mockImplementationOnce(async () => {
        vi.setSystemTime(bedtime);
        return { deliver: true };
      });
    const sleepCheck = vi
      .fn<NonNullable<PushChannelDeps['admitAmbientSleepWindow']>>()
      .mockResolvedValue({ deliver: false, reason: 'sleep-window' });
    const push = {
      ...deps,
      admitAnswerReady: admitPurpose,
      admitWatchdog: admitPurpose,
      admitHealthCanary: (key: string, _day: string, now: Date) => admitPurpose(key, now),
      admitAmbientSleepWindow: sleepCheck,
    };
    send.mockResolvedValueOnce({
      ok: false,
      unregistered: false,
      status: 503,
      reason: 'synthetic rejection',
    });
    expect((await notifyOwnerByPush(push, input)).legs).toMatchObject([{ status: 'failed' }]);

    vi.setSystemTime(new Date(bedtime.getTime() - 1_000));
    expect(await drainPushNotificationOutbox(push)).toBe(1);
    expect(admitPurpose).toHaveBeenCalledTimes(2);
    expect(sleepCheck).toHaveBeenCalledExactlyOnceWith('owner', bedtime);
    expect(send).toHaveBeenCalledOnce();
    expect([...rows.values()][0]).toMatchObject({
      status: 'skipped',
      attempts: 2,
      result: { reason: 'sleep-window' },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('opens the owner’s Noticing screen without exposing the health finding', async () => {
  const { deps, send, rows } = channel();
  await notifyOwnerByPush(
    { ...deps, admitHealthCanary: async () => ({ deliver: true }) },
    {
      purpose: 'health-canary',
      deliveryKey: 'health-canary:2026-01-12',
      conversationId,
      taskId,
      text: 'Synthetic private health finding',
    },
  );
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      data: { route: 'settings', section: 'noticing', agentId: 'owner' },
    }),
  );
  expect(JSON.stringify([...rows.values()])).not.toContain('Synthetic private health finding');
});

describe('watchdog push policy', () => {
  it('holds an initial watchdog during quiet hours and never sends its private detail', async () => {
    const { deps, send, rows } = channel();
    deps.admitWatchdog.mockResolvedValue({ deliver: false, reason: 'quiet-hours' });
    await expect(notifyOwnerByPush(deps, watchdog)).resolves.toMatchObject({
      legs: [{ status: 'skipped', reason: 'quiet-hours' }],
    });
    await notifyOwnerByPush(deps, watchdog);
    expect(deps.admitWatchdog).toHaveBeenCalledExactlyOnceWith(
      notificationDeliveryKey('outbox', 'owner', watchdog.deliveryKey),
      expect.any(Date),
    );
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify([...rows.values()])).not.toContain(watchdog.text);
  });

  it.each([true, false])(
    'only retries the still-active outage after a provider failure (active=%s)',
    async (active) => {
      const { deps, send, rows } = channel();
      send.mockResolvedValueOnce({
        ok: false,
        unregistered: false,
        status: 503,
        reason: 'synthetic rejection',
      });
      await notifyOwnerByPush(deps, watchdog);
      const [entry] = [...rows.entries()];
      if (!entry) throw new Error('Missing queued watchdog push');
      const [key, row] = entry;
      deps.isWatchdogEpisodeActive.mockResolvedValue(active);
      await drainPushNotificationOutbox(deps, new Date(+row.createdAt + 60_000));
      expect(deps.isWatchdogEpisodeActive).toHaveBeenLastCalledWith(
        'owner',
        notificationDeliveryKey('outbox', 'owner', watchdog.deliveryKey),
      );
      expect(send).toHaveBeenCalledTimes(active ? 2 : 1);
      expect(deps.admitWatchdog).toHaveBeenCalledTimes(active ? 2 : 1);
      expect(rows.get(key)).toMatchObject(
        active
          ? { status: 'delivered' }
          : { status: 'skipped', result: { reason: 'watchdog-episode-closed' } },
      );
    },
  );

  it('holds a watchdog if recovery overlaps the asynchronous policy read', async () => {
    const { deps, send } = channel();
    deps.isWatchdogEpisodeActive.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect((await notifyOwnerByPush(deps, watchdog)).legs).toMatchObject([
      { status: 'skipped', reason: 'watchdog-episode-closed' },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it('rechecks sleep if reading the current outage crosses bedtime', async () => {
    const bedtime = new Date('2026-08-25T22:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(+bedtime - 1) });
    try {
      const { deps, send } = channel();
      deps.isWatchdogEpisodeActive.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        vi.setSystemTime(bedtime);
        return true;
      });
      const admitAmbientSleepWindow = vi.fn(async () => ({
        deliver: false,
        reason: 'sleep-window' as const,
      }));
      expect(
        (await notifyOwnerByPush({ ...deps, admitAmbientSleepWindow }, watchdog)).legs,
      ).toMatchObject([{ status: 'skipped', reason: 'sleep-window' }]);
      expect(admitAmbientSleepWindow).toHaveBeenCalledWith('owner', bedtime);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a generic watchdog once to an eligible device and leaves approval delivery independent', async () => {
    const { deps, send } = channel();
    await notifyOwnerByPush(deps, watchdog);
    await notifyOwnerByPush(deps, watchdog);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      token: 'synthetic',
      environment: 'sandbox',
      title: 'Assistant',
      body: 'Scheduled checks need attention. Open Assistant for details.',
      category: 'ASSISTANT_UPDATE',
      expiresAt: 0,
      retryBeforeDispatch: false,
      data: { route: 'chat', agentId: 'owner' },
    });
    deps.admitWatchdog.mockResolvedValue({ deliver: false, reason: 'daily-cap' });
    await notifyApprovalsByPush(deps, [{ taskId, shortCode: 'A1B2', summary: 'Review the draft' }]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(deps.admitWatchdog).toHaveBeenCalledTimes(1);
  });

  it.each(['quiet-hours', 'daily-cap'] as const)(
    'checks %s on an old queued push delivery',
    async (reason) => {
      const { deps, rows } = channel();
      const attempt = vi.fn(async () => ({ ok: false, status: 503 }));
      deps.apns = { configured: () => true, send: attempt } as unknown as ApnsClient;
      deps.admitWatchdog
        .mockResolvedValueOnce({ deliver: true })
        .mockResolvedValue({ deliver: false, reason });
      await notifyOwnerByPush(deps, watchdog);
      const [entry] = rows.entries();
      if (!entry) throw new Error('Missing watchdog push');
      const [key, row] = entry;
      rows.set(key, {
        ...row,
        payload: {
          title: 'Older heading',
          body: WATCHDOG_OUTAGE_TEXT.sweep,
          category: 'ASSISTANT_UPDATE',
          data: { route: 'chat', agentId: 'owner' },
        },
      });
      await drainPushNotificationOutbox(deps, new Date(row.createdAt.getTime() + 60_000));
      expect(attempt).toHaveBeenCalledOnce();
      expect(rows.get(key)).toMatchObject({ status: 'skipped', result: { reason } });
    },
  );
});
