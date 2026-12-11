import { randomUUID } from 'node:crypto';
import {
  emptyPayrollSource,
  importPayrollRevision,
  isScheduledPayrollBriefing,
  matchesPayrollMessage,
  nextPayrollGrant,
  type PayrollSourceRepository,
  type PayrollSourceState,
  payrollRecordView,
  planPayrollPublication,
  recordPayrollPublication,
} from '@assistant/persistence';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { createPostgresNotificationsConversationRepository } from './notifications-conversation-repository.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { conversations, messages, payrollSources, tasks } from './schema.js';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

export function createPostgresPayrollSourceRepository(
  db: Db,
  agentId: string,
): PayrollSourceRepository {
  async function withState<T>(op: (state: PayrollSourceState, tx: Transaction) => Promise<T>) {
    return db.transaction(async (tx) => {
      await assertPostgresInstallationOwner(tx, agentId);
      await lockPostgresPrivacyObservationFence(tx, agentId);
      const [row] = await tx
        .select()
        .from(payrollSources)
        .where(eq(payrollSources.agentId, agentId));
      return op(row?.state ?? emptyPayrollSource(), tx);
    });
  }

  async function save(tx: Transaction, state: PayrollSourceState) {
    await tx
      .insert(payrollSources)
      .values({ agentId, state })
      .onConflictDoUpdate({ target: payrollSources.agentId, set: { state } });
  }

  return {
    configure: (input, now) =>
      withState(async (state, tx) => {
        const grant = nextPayrollGrant(input, state.grant, now);
        if (!grant) return null;
        if (grant !== state.grant) await save(tx, { ...state, grant });
        return grant;
      }),
    disable: (now) =>
      withState(async (state, tx) => {
        if (!state.grant?.enabled) return;
        const { audience: _audience, enabledAt: _enabledAt, ...input } = state.grant;
        const grant = nextPayrollGrant({ ...input, enabled: false }, state.grant, now);
        if (!grant) throw new Error('Payroll grant could not be disabled');
        await save(tx, { ...state, grant });
      }),
    importRevision: (input, now) =>
      withState(async (state, tx) => {
        const result = importPayrollRevision(state, input, now);
        if (result.status === 'saved') await save(tx, state);
        return result;
      }),
    read: (recordId) =>
      withState(async (state, tx) => {
        const record = state.records[recordId];
        if (!record) return null;
        const receipt = record.receipt;
        if (!receipt) return payrollRecordView(record);
        const [message] = await tx
          .select({ parts: messages.parts })
          .from(messages)
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .where(
            and(
              eq(conversations.agentId, agentId),
              eq(messages.conversationId, receipt.conversationId),
              eq(messages.id, receipt.messageId),
              eq(messages.taskId, receipt.taskId),
              isNull(messages.hiddenAt),
            ),
          );
        return payrollRecordView(
          record,
          matchesPayrollMessage(
            message?.parts,
            record.id,
            receipt.revision,
            Boolean(receipt.purchase),
          )
            ? receipt
            : null,
        );
      }),
    publish: (taskId, now, timeZone) =>
      withState(async (state, tx) => {
        const publication = planPayrollPublication(state, taskId, now, timeZone);
        if (!publication.candidates.length) return 0;
        const [task] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.agentId, agentId)));
        if (!isScheduledPayrollBriefing(task, agentId))
          throw new Error('Private transaction task is outside the ordinary scheduled briefing');
        const conversationId = await createPostgresNotificationsConversationRepository(
          tx as unknown as Db,
        ).getOrCreate(agentId);
        const [conversation] = await tx
          .select()
          .from(conversations)
          .where(and(eq(conversations.id, conversationId), eq(conversations.agentId, agentId)));
        if (conversation?.channel !== 'chat' || conversation.isPrimary)
          throw new Error('Payroll notice destination is unavailable');
        const messageId = randomUUID();
        await tx.insert(messages).values({
          id: messageId,
          conversationId,
          taskId,
          role: 'assistant',
          origin: 'assistant',
          text: '',
          parts: [{ type: 'text', text: publication.text }, ...publication.parts],
          createdAt: now,
        });
        await tx
          .update(conversations)
          .set({ updatedAt: now, archivedAt: null })
          .where(eq(conversations.id, conversationId));
        recordPayrollPublication(state, publication, { conversationId, messageId, taskId }, now);
        await save(tx, state);
        return publication.candidates.length;
      }),
  };
}
