import { isDeepStrictEqual } from 'node:util';
import { parseContactAliasEdit, parseContactAliasRead } from '@assistant/core';
import {
  type ContactAliasApproval,
  type ContactAliasChatRepository,
  type ContactAliasUnresolved,
  isContactAliasApproval,
} from '@assistant/persistence';
import { z } from 'zod';
import { register } from '../register.js';
import type { ToolRegistry } from '../registry.js';
import type { ToolContext } from '../types.js';

const subject = z.string().trim().min(1).max(120);
const editSchema = z.object({ subject, aliases: z.array(subject).max(20) });
type EditArgs = z.infer<typeof editSchema> & {
  _approvedContact?: ContactAliasApproval;
  refusal?: ContactAliasUnresolved;
};

function ownerChatRequest(ctx: ToolContext) {
  return ctx.conversationId && ctx.trust === 'owner' && !ctx.tainted
    ? (ctx.directOwnerChatText ?? '')
    : '';
}

export function registerContactAliasChatTools(
  registry: ToolRegistry,
  people: ContactAliasChatRepository,
) {
  register(
    registry,
    {
      name: 'contacts.aliases',
      description:
        'Read the exact ordered saved aliases for the full canonical name in the owner’s request.',
      inputSchema: z.strictObject({ subject }),
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (args, ctx) => {
        const requested = parseContactAliasRead(ownerChatRequest(ctx));
        if (!requested || args.subject !== requested.subject)
          return { outcome: 'owner_request_required' };
        const result = await people.findCanonical({
          agentId: ctx.agentId,
          subject: requested.subject,
        });
        if (result.outcome !== 'found') return result;
        const { id, name, aliases } = result.contact;
        return { outcome: 'found', contact: { id, name, aliases } };
      },
    },
    { ownerOnly: true, confidentialRead: true },
  );

  register(
    registry,
    {
      name: 'contacts.update',
      description:
        'Ask the owner to confirm replacing the entire alias list for one saved person. An empty list requires an explicit clear request.',
      inputSchema: editSchema,
      risk: (args: EditArgs) => (args._approvedContact ? 'approval' : 'autonomous'),
      acceptsUntrustedInput: false,
      transactionalOutcome: true,
      approvalBindingArgument: '_approvedContact',
      prepareSecurity: async (args: EditArgs, ctx, phase): Promise<EditArgs> => {
        const requested = parseContactAliasEdit(ownerChatRequest(ctx));
        if (
          !requested ||
          requested.subject !== args.subject ||
          !isDeepStrictEqual(requested.aliases, args.aliases)
        )
          throw new Error('The alias list does not match the signed-in owner request');
        if (phase === 'approved') {
          const bound = args._approvedContact;
          if (
            !isContactAliasApproval(bound) ||
            bound.agentId !== ctx.agentId ||
            !isDeepStrictEqual(bound.aliases, requested.aliases)
          )
            throw new Error('Alias confirmation has changed or belongs to another owner');
          return args;
        }
        const target = await people.findCanonical({
          agentId: ctx.agentId,
          subject: requested.subject,
        });
        if (target.outcome !== 'found') return { ...requested, refusal: target.outcome };
        return {
          ...requested,
          _approvedContact: {
            agentId: ctx.agentId,
            contactId: target.contact.id,
            name: target.contact.name,
            expectedVersion: target.contact.revision,
            aliases: requested.aliases,
          },
        };
      },
      approvalSummary: (args: EditArgs) =>
        args.aliases.length
          ? `Replace saved aliases for ${args._approvedContact?.name} with ${args.aliases.join(', ')}`
          : `Clear all saved aliases for ${args._approvedContact?.name}`,
      execute: async (args: EditArgs, ctx) => {
        const requested = parseContactAliasEdit(ownerChatRequest(ctx));
        if (
          !requested ||
          requested.subject !== args.subject ||
          !isDeepStrictEqual(requested.aliases, args.aliases) ||
          !ctx.execution ||
          !ctx.taskLeaseToken ||
          !ctx.operationId
        )
          return { ok: false, outcome: 'owner_request_required' };
        if (!args._approvedContact)
          return { ok: false, outcome: args.refusal, operationId: ctx.operationId };
        return people.applyAliases(
          {
            agentId: ctx.agentId,
            subject: requested.subject,
            binding: args._approvedContact,
          },
          {
            taskId: ctx.taskId,
            dbToolCallId: ctx.execution.dbToolCallId,
            modelToolCallId: ctx.operationId,
            taskLeaseToken: ctx.taskLeaseToken,
          },
        );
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
