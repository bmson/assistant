import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  driver: 'firestore',
  store: { id: 'firestore-store' },
  agentId: 'configured-owner-agent',
  commandRepositoryPolicies: [] as unknown[],
  application: {
    archiveActivityWithRepository: vi.fn(),
    archiveOldActivityWithRepository: vi.fn(),
    getTaskDetailWithRepository: vi.fn(),
    getActivityStatusWithRepository: vi.fn(),
    listActivityWithRepository: vi.fn(),
    restoreActivityWithRepository: vi.fn(),
    taskActivityChecklistCorrectionPolicy: { id: 'checklist-correction-policy' },
    taskActivityChecklistCancellationPolicy: { id: 'checklist-cancellation-policy' },
    cancelPendingChecklistWithRepository: vi.fn(),
  },
}));

vi.mock('@assistant/config', () => ({
  loadConfig: () => ({
    PERSISTENCE_DRIVER: mocked.driver,
    FIRESTORE_AGENT_ID: mocked.agentId,
  }),
}));
vi.mock('@/lib/server', () => ({
  getFirestoreInstallationStore: () => {
    if (mocked.driver !== 'firestore') throw new Error('Firestore mode is not enabled');
    return mocked.store;
  },
}));
vi.mock('@assistant/application/tasks', () => mocked.application);
vi.mock('@assistant/firestore', () => ({
  FirestoreTaskActivityRepository: class {
    constructor(readonly store: unknown) {}
  },
  FirestoreTaskActivityCommandRepository: class {
    constructor(
      readonly store: unknown,
      readonly correctionPolicy: unknown,
      readonly cancellationPolicy: unknown,
    ) {
      mocked.commandRepositoryPolicies.push([correctionPolicy, cancellationPolicy]);
    }
  },
}));

import {
  archiveOldTaskActivity,
  archiveTaskActivity,
  cancelTaskChecklistItemActivity,
  getTaskActivityDetail,
  getTaskActivityStatus,
  listTaskActivity,
  restoreTaskActivity,
} from './task-activity.js';

describe('web Activity persistence dispatch', () => {
  beforeEach(() => {
    mocked.driver = 'firestore';
    mocked.commandRepositoryPolicies.length = 0;
    for (const method of Object.values(mocked.application)) {
      if (vi.isMockFunction(method)) method.mockReset();
    }
  });

  it('fails closed before reading or mutating Activity in legacy mode', () => {
    mocked.driver = 'postgres';
    expect(() => listTaskActivity({ archived: false, filter: 'working' })).toThrow(
      'Firestore mode is not enabled',
    );
    expect(() => archiveTaskActivity('task-id')).toThrow('Firestore mode is not enabled');
    expect(mocked.application.listActivityWithRepository).not.toHaveBeenCalled();
    expect(mocked.application.archiveActivityWithRepository).not.toHaveBeenCalled();
  });

  it('uses Firestore repositories and the configured owner ID for every Activity operation', async () => {
    const filter = { archived: true, filter: 'all' as const };
    await listTaskActivity(filter);
    await getTaskActivityDetail('task-id', { before: new Date('2026-09-20T12:00:00Z') });
    await archiveTaskActivity('task-id');
    await restoreTaskActivity('task-id');
    await archiveOldTaskActivity();
    const cancellation = {
      taskId: 'task-id',
      itemId: 'outcome-1',
      expectedRevision: 2,
      expectedCancellationRevision: 1,
      ownerMessageId: '11111111-1111-4111-8111-111111111111',
    };
    await cancelTaskChecklistItemActivity(cancellation);

    const listRepository = mocked.application.listActivityWithRepository.mock.calls[0]?.[0] as {
      store: unknown;
    };
    const detailRepository = mocked.application.getTaskDetailWithRepository.mock.calls[0]?.[0] as {
      store: unknown;
    };
    expect(listRepository.store).toBe(mocked.store);
    expect(mocked.application.listActivityWithRepository).toHaveBeenCalledWith(
      expect.any(Object),
      mocked.agentId,
      filter,
    );
    expect(detailRepository.store).toBe(mocked.store);
    expect(mocked.application.getTaskDetailWithRepository).toHaveBeenCalledWith(
      expect.any(Object),
      mocked.agentId,
      'task-id',
      { before: new Date('2026-09-20T12:00:00Z') },
    );
    expect(mocked.application.archiveActivityWithRepository).toHaveBeenCalledWith(
      expect.objectContaining({ store: mocked.store }),
      mocked.agentId,
      'task-id',
    );
    expect(mocked.application.restoreActivityWithRepository).toHaveBeenCalledWith(
      expect.objectContaining({ store: mocked.store }),
      mocked.agentId,
      'task-id',
    );
    expect(mocked.application.archiveOldActivityWithRepository).toHaveBeenCalledWith(
      expect.objectContaining({ store: mocked.store }),
      mocked.agentId,
      30,
      undefined,
      undefined,
    );
    expect(mocked.application.cancelPendingChecklistWithRepository).toHaveBeenCalledWith(
      expect.objectContaining({ store: mocked.store }),
      mocked.agentId,
      cancellation,
    );
    expect(mocked.commandRepositoryPolicies).toEqual([
      [
        mocked.application.taskActivityChecklistCorrectionPolicy,
        mocked.application.taskActivityChecklistCancellationPolicy,
      ],
      [
        mocked.application.taskActivityChecklistCorrectionPolicy,
        mocked.application.taskActivityChecklistCancellationPolicy,
      ],
      [
        mocked.application.taskActivityChecklistCorrectionPolicy,
        mocked.application.taskActivityChecklistCancellationPolicy,
      ],
      [
        mocked.application.taskActivityChecklistCorrectionPolicy,
        mocked.application.taskActivityChecklistCancellationPolicy,
      ],
    ]);
  });

  it('binds compact status reads to the configured Firestore owner', async () => {
    mocked.application.getActivityStatusWithRepository.mockResolvedValue({
      id: 'task-id',
      status: 'done',
    });
    expect(await getTaskActivityStatus('task-id')).toMatchObject({ status: 'done' });
    const repository = mocked.application.getActivityStatusWithRepository.mock.calls.at(
      -1,
    )?.[0] as {
      store: unknown;
    };
    expect(repository.store).toBe(mocked.store);
    expect(mocked.application.getActivityStatusWithRepository).toHaveBeenCalledWith(
      expect.any(Object),
      mocked.agentId,
      'task-id',
    );
  });
});
