import { changeGoalStatus } from '@assistant/application/goals';
import { cancelActivity } from '@assistant/application/tasks';
import { getAgent } from '@assistant/core';
import { type Db, goals, tasks } from '@assistant/db';
import {
  assertFirestoreInstallationOwner,
  decodeRecord,
  documentKey,
  FirestoreGoalMutationRepository,
  FirestoreGoalReadRepository,
  FirestoreTaskActivityCommandRepository,
  type InstallationStore,
} from '@assistant/firestore';
import type { Records } from '@assistant/persistence';
import { OWNER_WORK_LOOKUP_LIMIT, type OwnerWorkTools } from '@assistant/tools/builtin';
import { and, eq, isNull } from 'drizzle-orm';

const limit = OWNER_WORK_LOOKUP_LIMIT + 1;

function missionRecord(row: Pick<Records['tasks'], 'id' | 'status' | 'title' | 'trigger'>) {
  const instruction = (row.trigger as { payload?: { instruction?: unknown } } | null)?.payload
    ?.instruction;
  return {
    id: row.id,
    status: row.status,
    name: row.title || (typeof instruction === 'string' ? instruction : row.id),
  };
}

function goalRecord(row: Pick<Records['goals'], 'id' | 'title' | 'status'>) {
  return { id: row.id, name: row.title, status: row.status };
}

export function postgresOwnerWork(db: Db): OwnerWorkTools {
  return {
    async list(agentId, kind) {
      if (kind === 'goal') {
        const rows = await db
          .select()
          .from(goals)
          .where(and(eq(goals.agentId, agentId), isNull(goals.archivedAt)))
          .limit(limit);
        return rows.map(goalRecord);
      }
      const rows = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.agentId, agentId), eq(tasks.type, 'mission'), isNull(tasks.archivedAt)))
        .limit(limit);
      return rows.map(missionRecord);
    },
    async cancel(agentId, kind, target, requestTaskId) {
      if ((await getAgent(db)).id !== agentId) return null;
      if (kind === 'mission') {
        const [row] = await db
          .select()
          .from(tasks)
          .where(
            and(eq(tasks.agentId, agentId), eq(tasks.id, target.id), eq(tasks.type, 'mission')),
          );
        if (!row || row.archivedAt || missionRecord(row).name !== target.name) return null;
        const { current, transitioned } = await cancelActivity(db, row.id);
        return (
          current && { target: { ...missionRecord(row), status: current.status }, transitioned }
        );
      }
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(goals)
          .where(and(eq(goals.agentId, agentId), eq(goals.id, target.id)))
          .for('update');
        if (!row || row.archivedAt || row.title !== target.name) return null;
        if (row.researchAssignment) return 'protected';
        if (row.status === 'done' || row.status === 'abandoned')
          return { target: goalRecord(row), transitioned: false };
        const [request] = await tx
          .select({ goalId: tasks.goalId })
          .from(tasks)
          .where(and(eq(tasks.agentId, agentId), eq(tasks.id, requestTaskId)));
        if (request?.goalId === row.id) return 'use_another_chat';
        await changeGoalStatus(tx as unknown as Db, row.id, 'abandoned');
        const [saved] = await tx
          .select()
          .from(goals)
          .where(and(eq(goals.agentId, agentId), eq(goals.id, row.id)));
        return saved ? { target: goalRecord(saved), transitioned: true } : null;
      });
    },
  };
}

export function firestoreOwnerWork(store: InstallationStore, ownerId: string): OwnerWorkTools {
  const goals = new FirestoreGoalReadRepository(store, ownerId);
  const goalCommands = new FirestoreGoalMutationRepository(store, ownerId);
  const taskCommands = new FirestoreTaskActivityCommandRepository(store);
  return {
    async list(agentId, kind) {
      if (agentId !== ownerId) return [];
      if (kind === 'goal') return (await goals.listStanding(agentId)).map(goalRecord);
      await assertFirestoreInstallationOwner(store, agentId);
      const rows = await store
        .collection('tasks')
        .where('agentId', '==', agentId)
        .where('type', '==', 'mission')
        .limit(limit)
        .get();
      if (rows.size >= limit) throw new Error('Too many missions to identify one safely');
      return rows.docs.flatMap((doc) => {
        const row = decodeRecord<Records['tasks']>(doc.data());
        if (row.agentId !== agentId || documentKey(row.id) !== doc.id)
          throw new Error('Mission record identity mismatch');
        return row.archivedAt ? [] : [missionRecord(row)];
      });
    },
    async cancel(agentId, kind, target, requestTaskId) {
      if (agentId !== ownerId) return null;
      if (kind === 'mission') {
        const snapshot = await store.doc('tasks', target.id).get();
        if (!snapshot.exists) return null;
        const row = decodeRecord<Records['tasks']>(snapshot.data());
        if (
          row.id !== target.id ||
          row.agentId !== agentId ||
          row.type !== 'mission' ||
          row.archivedAt ||
          missionRecord(row).name !== target.name
        )
          return null;
        const { current, transitioned } = await taskCommands.cancel(agentId, row.id);
        return (
          current && { target: { ...missionRecord(row), status: current.status }, transitioned }
        );
      }
      const row = await goals.get(agentId, target.id);
      if (!row || row.archivedAt || row.title !== target.name) return null;
      if (row.researchAssignment) return 'protected';
      if (row.status === 'done' || row.status === 'abandoned')
        return { target: goalRecord(row), transitioned: false };
      const request = await store.doc('tasks', requestTaskId).get();
      if (request.get('goalId') === row.id) return 'use_another_chat';
      const transitioned = await goalCommands.setStatus(row.id, 'abandoned', {
        title: row.title,
        status: row.status,
      });
      const saved = await goals.get(agentId, row.id);
      return saved && saved.title === target.name && !saved.archivedAt
        ? { target: goalRecord(saved), transitioned }
        : null;
    },
  };
}
