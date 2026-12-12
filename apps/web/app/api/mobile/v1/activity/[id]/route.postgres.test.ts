import { randomUUID } from 'node:crypto';
import { createActivityCorrectionRouteFixture } from '@assistant/application/test-support';
import { resetConfigForTest } from '@assistant/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ allowed: vi.fn() }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: auth.allowed,
  mobileJson: (value: unknown, init?: ResponseInit) => Response.json(value, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

// Checklist correction reads Firestore only since PostgreSQL retirement stage 2b;
// its route behaviour is covered against the emulator in route.test.ts.
describe('mobile Activity checklist cancellation in PostgreSQL mode', () => {
  const cancellationMessageId = randomUUID();
  let route: typeof import('./route.js') | undefined;

  beforeAll(async () => {
    if (!process.env.ASSISTANT_TEST_TARGET_TOKEN)
      throw new Error('Requires the isolated test database allocator');
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    auth.allowed.mockResolvedValue(true);
    route = await import('./route.js');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  function cancelChecklist(
    id: string,
    itemId: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Response> {
    if (!route) throw new Error('Route fixture is not initialized');
    return route.POST(
      new Request(`http://localhost/api/mobile/v1/activity/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'cancel-checklist',
          itemId,
          expectedRevision: 0,
          expectedCancellationRevision: 0,
          ownerMessageId: cancellationMessageId,
          ...overrides,
        }),
      }),
      { params: Promise.resolve({ id }) },
    );
  }

  function getCancellation(id: string, ownerMessageId: string): Promise<Response> {
    if (!route) throw new Error('Route fixture is not initialized');
    return route.GET(
      new Request(
        `http://localhost/api/mobile/v1/activity/${id}?cancellationOwnerMessageId=${ownerMessageId}`,
      ),
      { params: Promise.resolve({ id }) },
    );
  }

  it('cancels exactly one selected item and reconciles its owner audit', async () => {
    if (!route) throw new Error('Route fixture is not initialized');
    const cancellationFixture = await createActivityCorrectionRouteFixture();
    try {
      const cancellationTaskId = cancellationFixture.taskId;
      const cancellationItemId = cancellationFixture.checklist.items.find(
        (item) => item.kind === 'reminder',
      )?.id;
      if (!cancellationItemId) throw new Error('Route fixture has no reminder checklist item');

      auth.allowed.mockResolvedValueOnce(false);
      expect((await cancelChecklist(cancellationTaskId, cancellationItemId)).status).toBe(401);
      expect(
        (await cancelChecklist(cancellationFixture.foreignTaskId, cancellationItemId)).status,
      ).toBe(404);
      expect(
        (await cancelChecklist(cancellationTaskId, cancellationItemId, { extra: true })).status,
      ).toBe(400);
      expect(
        (await cancelChecklist(cancellationTaskId, cancellationItemId, { expectedRevision: 1 }))
          .status,
      ).toBe(409);
      expect(
        (
          await cancelChecklist(cancellationTaskId, cancellationItemId, {
            expectedCancellationRevision: 1,
          })
        ).status,
      ).toBe(409);

      const confirmed = await cancelChecklist(cancellationTaskId, cancellationItemId);
      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toMatchObject({
        ok: true,
        outcome: 'cancelled',
        transitioned: true,
        taskId: cancellationTaskId,
        itemId: cancellationItemId,
        ownerMessageId: cancellationMessageId,
        checklistRevision: 0,
        cancellationRevision: 1,
      });
      const replay = await cancelChecklist(cancellationTaskId, cancellationItemId);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        outcome: 'already_cancelled',
        transitioned: false,
        ownerMessageId: cancellationMessageId,
      });
      const audit = await getCancellation(cancellationTaskId, cancellationMessageId);
      expect(audit.status).toBe(200);
      expect(await audit.json()).toMatchObject({
        id: cancellationTaskId,
        checklistRevision: 0,
        cancellationRevision: 1,
        audit: {
          revision: 1,
          checklistRevision: 0,
          taskId: cancellationTaskId,
          ownerMessageId: cancellationMessageId,
          itemIds: [cancellationItemId],
        },
      });
      expect(await cancellationFixture.readMessage(cancellationMessageId)).toHaveLength(1);
      expect(await cancellationFixture.readTask(cancellationTaskId)).toMatchObject({
        status: 'pending',
        queue_generation: 3,
      });
    } finally {
      await cancellationFixture.dispose();
    }
  });
});
