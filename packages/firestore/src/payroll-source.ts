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
  type Records,
  recordPayrollPublication,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertFirestoreInstallationOwner } from './installation-owner.js';
import { FirestoreOwnerNoticeRepository } from './owner-notices.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function createFirestorePayrollSourceRepository(
  store: InstallationStore,
  agentId: string,
): PayrollSourceRepository {
  const ref = store.doc('payrollSources', agentId);
  async function withState<T>(op: (state: PayrollSourceState, tx: Transaction) => Promise<T>) {
    await assertFirestoreInstallationOwner(store, agentId);
    return store.db.runTransaction(async (tx) => {
      await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
      const row = await tx.get(ref);
      if (row.exists && row.get('agentId') !== agentId)
        throw new Error('Payroll source owner mismatch');
      return op(
        row.exists ? decodeRecord<PayrollSourceState>(row.get('state')) : emptyPayrollSource(),
        tx,
      );
    });
  }

  function save(tx: Transaction, state: PayrollSourceState) {
    tx.set(ref, encodeRecord({ agentId, state }));
  }

  return {
    configure: (input, now) =>
      withState(async (state, tx) => {
        const grant = nextPayrollGrant(input, state.grant, now);
        if (!grant) return null;
        if (grant !== state.grant) save(tx, { ...state, grant });
        return grant;
      }),
    disable: (now) =>
      withState(async (state, tx) => {
        if (!state.grant?.enabled) return;
        const { audience: _audience, enabledAt: _enabledAt, ...input } = state.grant;
        const grant = nextPayrollGrant({ ...input, enabled: false }, state.grant, now);
        if (!grant) throw new Error('Payroll grant could not be disabled');
        save(tx, { ...state, grant });
      }),
    importRevision: (input, now) =>
      withState(async (state, tx) => {
        const result = importPayrollRevision(state, input, now);
        if (result.status === 'saved') save(tx, state);
        return result;
      }),
    read: (recordId) =>
      withState(async (state, tx) => {
        const record = state.records[recordId];
        if (!record) return null;
        const receipt = record.receipt;
        if (!receipt) return payrollRecordView(record);
        const [message, conversation] = await tx.getAll(
          store.doc('messages', receipt.messageId),
          store.doc('conversations', receipt.conversationId),
        );
        const current =
          conversation?.get('agentId') === agentId &&
          message?.get('id') === receipt.messageId &&
          message?.get('conversationId') === receipt.conversationId &&
          message?.get('taskId') === receipt.taskId &&
          message?.get('hiddenAt') == null &&
          matchesPayrollMessage(
            message?.get('parts'),
            record.id,
            receipt.revision,
            Boolean(receipt.purchase),
          );
        return payrollRecordView(record, current ? receipt : null);
      }),
    publish: (taskId, now, timeZone) =>
      withState(async (state, tx) => {
        const publication = planPayrollPublication(state, taskId, now, timeZone);
        if (!publication.candidates.length) return 0;
        const task = await tx.get(store.doc('tasks', taskId));
        if (
          !isScheduledPayrollBriefing(
            decodeRecord<Records['tasks'] | undefined>(task.data()),
            agentId,
          )
        )
          throw new Error('Private transaction task is outside the ordinary scheduled briefing');
        const notices = new FirestoreOwnerNoticeRepository(store, agentId);
        const destination = await notices.prepareNoticeInTransaction(tx, taskId, 'notifications');
        const messageId = randomUUID();
        notices.appendNoticeInTransaction(tx, destination, {
          id: messageId,
          taskId,
          text: '',
          extraParts: [{ type: 'text', text: publication.text }, ...publication.parts],
          now,
        });
        recordPayrollPublication(
          state,
          publication,
          {
            conversationId: destination.row.id,
            messageId,
            taskId,
          },
          now,
        );
        save(tx, state);
        return publication.candidates.length;
      }),
  };
}
