import { parseMemoryForget } from '@assistant/core';
import {
  isMemoryForgetChatBinding,
  type MemoryForgetChatBinding,
  type MemoryForgetChatRepository,
} from '@assistant/persistence';
import { z } from 'zod';
import { register } from '../register.js';
import type { ToolRegistry } from '../registry.js';

const approvalBinding = '_approvedNote';
const schema = z.object({ selector: z.string().trim().min(3).max(160) });
type PreparedArgs = z.infer<typeof schema> & {
  _approvedNote?: MemoryForgetChatBinding;
  refusal?: 'ambiguous_memory' | 'memory_not_found' | 'stale_target' | 'lookup_unavailable';
};

export function registerPortableMemoryForgetTool(
  registry: ToolRegistry,
  memory: MemoryForgetChatRepository,
  onForgotten: (agentId: string, memoryId: string) => Promise<void>,
): ToolRegistry {
  register(
    registry,
    {
      name: 'memory.forget',
      description:
        'Request confirmation to remove one saved note. Use the exact quoted phrase supplied by the owner in this chat turn.',
      inputSchema: schema,
      risk: (args: PreparedArgs) => (args._approvedNote ? 'approval' : 'autonomous'),
      acceptsUntrustedInput: false,
      transactionalOutcome: true,
      approvalBindingArgument: approvalBinding,
      prepareSecurity: async (args: PreparedArgs, ctx, phase): Promise<PreparedArgs> => {
        const requested = parseMemoryForget(ctx.directOwnerChatText ?? '');
        if (
          !requested ||
          requested !== args.selector ||
          !ctx.conversationId ||
          ctx.trust !== 'owner' ||
          ctx.tainted
        )
          throw new Error('An exact signed-in owner chat request is required');
        if (phase === 'approved') {
          if (
            !isMemoryForgetChatBinding(args._approvedNote) ||
            args._approvedNote.agentId !== ctx.agentId
          )
            throw new Error('The saved-note confirmation is missing or has the wrong owner');
          return args;
        }
        const target = await memory.prepareForgetByChat({
          agentId: ctx.agentId,
          selector: requested,
        });
        return 'outcome' in target
          ? { selector: requested, refusal: target.outcome }
          : { selector: requested, _approvedNote: target };
      },
      approvalSummary: (args: PreparedArgs) =>
        `Forget this saved note? “${args._approvedNote?.content ?? ''}” Your past chats stay in history.`,
      execute: async (args: PreparedArgs, ctx) => {
        const { selector, _approvedNote: binding, refusal } = args;
        const requested = parseMemoryForget(ctx.directOwnerChatText ?? '');
        if (
          !requested ||
          requested !== selector ||
          !ctx.conversationId ||
          ctx.trust !== 'owner' ||
          ctx.tainted ||
          !ctx.operationId ||
          !ctx.execution ||
          !ctx.taskLeaseToken
        )
          return { ok: false, outcome: 'owner_request_required' };
        if (!binding) return { ok: false, outcome: refusal, operationId: ctx.operationId };
        const result = await memory.forgetByChat(
          { selector, agentId: ctx.agentId, binding },
          {
            taskId: ctx.taskId,
            taskLeaseToken: ctx.taskLeaseToken,
            dbToolCallId: ctx.execution.dbToolCallId,
            modelToolCallId: ctx.operationId,
          },
        );
        if (result.outcome === 'forgotten') await onForgotten(ctx.agentId, result.memoryId);
        return result;
      },
    },
    {
      ownerOnly: true,
      confidentialRead: true,
      writesMemory: true,
      autonomyFloor: true,
      blanketAllowIneligible: true,
    },
  );
  return registry;
}
