import { isDeepStrictEqual } from 'node:util';
import type { OwnerChatWriteTransaction } from '@assistant/persistence';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import {
  type PostgresPrivacyObservationTransaction,
  withPostgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import { approvals, tasks, toolCalls } from './schema.js';

export function postgresOwnerChatWrite(
  db: Db,
): OwnerChatWriteTransaction<PostgresPrivacyObservationTransaction> {
  return ({ agentId, operation }, run) =>
    withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
      await assertPostgresInstallationOwner(tx, agentId);
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, operation.taskId),
            eq(tasks.agentId, agentId),
            eq(tasks.status, 'running'),
            eq(tasks.trust, 'owner'),
            eq(tasks.type, 'chat_turn'),
            sql`${tasks.conversationId} is not null and ${tasks.trigger}->>'source' = 'chat'`,
            eq(tasks.leaseToken, operation.taskLeaseToken),
            gt(tasks.lockedUntil, sql`clock_timestamp()`),
          ),
        )
        .for('update');
      if (!task) throw new Error('Owner chat operation lost its task lease');

      const scope = and(
        eq(toolCalls.id, operation.dbToolCallId),
        eq(toolCalls.taskId, operation.taskId),
      );
      const [call] = await tx.select().from(toolCalls).where(scope).for('update');
      if (!call) throw new Error('Owner chat operation is missing its admitted call');
      const [approval] = call.approvalId
        ? await tx.select().from(approvals).where(eq(approvals.id, call.approvalId)).for('share')
        : [];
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
        const [saved] = await tx
          .update(toolCalls)
          .set({ ...patch, ...(patch.status === 'succeeded' ? { finishedAt: sql`now()` } : {}) })
          .where(and(scope, eq(toolCalls.status, 'executing')))
          .returning({ id: toolCalls.id });
        if (!saved) throw new Error('Owner chat operation lost its executing call');
      });
    });
}
