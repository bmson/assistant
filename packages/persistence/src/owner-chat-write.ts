import { isDeepStrictEqual } from 'node:util';
import type { Records } from './records.js';

export interface OwnerChatWriteOperation {
  taskId: string;
  dbToolCallId: string;
  modelToolCallId: string;
  taskLeaseToken: string;
}

export type OwnerChatWriteReceipt<Result> = Result & { ok: boolean; operationId: string };

interface OwnerChatWriteScope {
  agentId: string;
  operation: OwnerChatWriteOperation;
}

type LedgerPatch = Partial<Pick<Records['toolCalls'], 'status' | 'result'>>;

export type OwnerChatWriteTransaction<Tx> = <T>(
  scope: OwnerChatWriteScope,
  run: (
    tx: Tx,
    call: Records['toolCalls'],
    write: (patch: LedgerPatch) => Promise<void>,
  ) => Promise<T>,
) => Promise<T>;

/** Settle the approved call and its storage-only effect in the same transaction. */
export function runConfirmedOwnerChatWrite<Tx, Result extends { outcome: string }>(
  transaction: OwnerChatWriteTransaction<Tx>,
  request: OwnerChatWriteScope & {
    tool: string;
    args: object;
    expectedTarget: string;
    resultTarget: (value: Result) => string | undefined;
    apply: (tx: Tx) => Promise<Result>;
  },
): Promise<OwnerChatWriteReceipt<Result>> {
  const { operation, tool } = request;
  return transaction(request, async (tx, call, write) => {
    const decision = call.decision as Record<string, unknown> | null;
    if (
      call.id !== operation.dbToolCallId ||
      call.taskId !== operation.taskId ||
      call.toolName !== tool ||
      call.risk !== 'approval' ||
      !call.approvalId ||
      decision?.modelToolCallId !== operation.modelToolCallId ||
      !isDeepStrictEqual(call.args, request.args)
    )
      throw new Error('Owner chat operation does not match its approved call');

    if (call.status === 'succeeded') {
      const result = call.result as OwnerChatWriteReceipt<Result> | null;
      const target = result && request.resultTarget(result);
      if (
        !result ||
        result.operationId !== operation.modelToolCallId ||
        result.ok !== Boolean(target) ||
        (target && target !== request.expectedTarget)
      )
        throw new Error('Owner chat receipt does not match its approved target');
      return result;
    }
    if (call.status !== 'executing') throw new Error('Owner chat operation cannot execute');
    const result = await request.apply(tx);
    const target = request.resultTarget(result);
    if (target && target !== request.expectedTarget)
      throw new Error('Owner chat result does not match its approved target');
    const receipt = { ...result, ok: Boolean(target), operationId: operation.modelToolCallId };
    await write({ status: 'succeeded', result: receipt });
    return receipt;
  });
}
