import { isDeepStrictEqual } from 'node:util';
import type { OwnerChatWriteTransaction, Records } from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export function firestoreOwnerChatWrite(
  store: InstallationStore,
  configuredAgentId: string,
): OwnerChatWriteTransaction<Transaction> {
  return ({ agentId, operation }, run) =>
    store.db.runTransaction(async (tx) => {
      if (agentId !== configuredAgentId)
        throw new Error('Owner chat operation has the wrong owner');
      const owners = await tx.get(store.collection('agents').limit(2));
      const owner = owners.docs[0];
      if (
        owners.size !== 1 ||
        !owner ||
        owner.get('id') !== agentId ||
        owner.id !== documentKey(agentId)
      )
        throw new Error('Owner chat operation requires one configured owner');
      await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
      const taskRef = store.doc('tasks', operation.taskId);
      const callRef = store.doc('toolCalls', operation.dbToolCallId);
      const [taskSnapshot, callSnapshot] = await Promise.all([tx.get(taskRef), tx.get(callRef)]);
      const task = decodeRecord<Records['tasks'] | undefined>(taskSnapshot.data());
      if (
        !task ||
        task.id !== operation.taskId ||
        task.agentId !== agentId ||
        task.status !== 'running' ||
        task.trust !== 'owner' ||
        task.type !== 'chat_turn' ||
        !task.conversationId ||
        (task.trigger as { source?: string } | null)?.source !== 'chat' ||
        task.leaseToken !== operation.taskLeaseToken ||
        !(task.lockedUntil instanceof Date) ||
        task.lockedUntil.getTime() <= store.now().getTime()
      )
        throw new Error('Owner chat operation lost its task lease');
      const call = decodeRecord<Records['toolCalls'] | undefined>(callSnapshot.data());
      if (!call) throw new Error('Owner chat operation is missing its admitted call');
      const approval = call.approvalId
        ? decodeRecord<Records['approvals'] | undefined>(
            (await tx.get(store.doc('approvals', call.approvalId))).data(),
          )
        : undefined;
      if (
        !approval ||
        approval.taskId !== call.taskId ||
        approval.toolCallId !== call.id ||
        approval.status !== 'approved' ||
        approval.resolvedVia !== 'web' ||
        !isDeepStrictEqual(approval.payload, call.args)
      )
        throw new Error('Owner chat operation requires its exact signed-in confirmation');
      return run(tx, call, async (patch) => {
        tx.update(
          callRef,
          encodeRecord({
            ...patch,
            ...(patch.status === 'succeeded' ? { finishedAt: store.now() } : {}),
          }),
        );
      });
    });
}
