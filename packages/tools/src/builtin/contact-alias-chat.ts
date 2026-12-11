import { isDeepStrictEqual } from 'node:util';
import { parseContactAliasRead, parseContactDetailsRead, parseContactEdit } from '@assistant/core';
import {
  type ContactAliasApproval,
  type ContactAliasChatRepository,
  type ContactAliasUnresolved,
  contactEditFields,
  isContactAliasApproval,
} from '@assistant/persistence';
import { z } from 'zod';
import { register } from '../register.js';
import type { ToolRegistry } from '../registry.js';
import type { ToolContext } from '../types.js';

const subject = z.string().trim().min(1).max(120);
const editSchema = z
  .object({
    subject,
    aliases: z.array(subject).max(20).optional(),
    newName: subject.optional(),
    relationship: z.string().trim().max(80).optional(),
  })
  .refine(
    (args) =>
      [args.aliases, args.newName, args.relationship].filter((field) => field !== undefined)
        .length === 1,
  );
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
  refreshOwnerCard: (agentId: string) => Promise<unknown>,
) {
  for (const name of ['contacts.aliases', 'contacts.details'] as const) {
    register(
      registry,
      {
        name,
        description:
          name === 'contacts.aliases'
            ? 'Read the exact ordered saved aliases for the full canonical name in the owner’s request.'
            : 'Read one saved person’s exact name and relationship label from People.',
        inputSchema: z.strictObject({ subject }),
        risk: 'autonomous',
        acceptsUntrustedInput: false,
        execute: async (args, ctx) => {
          const parse =
            name === 'contacts.aliases' ? parseContactAliasRead : parseContactDetailsRead;
          const requested = parse(ownerChatRequest(ctx));
          if (!requested || args.subject !== requested.subject)
            return { outcome: 'owner_request_required' };
          const result = await people.findCanonical({
            agentId: ctx.agentId,
            subject: requested.subject,
          });
          if (result.outcome !== 'found') return result;
          const { id, name: savedName, aliases, relationship } = result.contact;
          return {
            outcome: 'found',
            contact: {
              id,
              name: savedName,
              aliases,
              ...(name === 'contacts.details' ? { relationship } : {}),
            },
          };
        },
      },
      { ownerOnly: true, confidentialRead: true },
    );
  }

  register(
    registry,
    {
      name: 'contacts.update',
      description:
        'Confirm one edit to a saved contact’s name, alias list, or relationship label with the signed-in owner. Clear aliases with an empty array or a relationship label with an empty string only when explicitly requested.',
      inputSchema: editSchema,
      risk: (args: EditArgs) => (args._approvedContact ? 'approval' : 'autonomous'),
      acceptsUntrustedInput: false,
      transactionalOutcome: true,
      approvalBindingArgument: '_approvedContact',
      prepareSecurity: async (args: EditArgs, ctx, phase): Promise<EditArgs> => {
        const requested = parseContactEdit(ownerChatRequest(ctx));
        const { _approvedContact: bound, refusal: _refusal, ...proposed } = args;
        if (!requested || !isDeepStrictEqual(requested, proposed))
          throw new Error('The contact edit does not match the signed-in owner request');
        if (phase === 'approved') {
          if (
            !isContactAliasApproval(bound) ||
            bound.agentId !== ctx.agentId ||
            !isDeepStrictEqual(contactEditFields(bound), contactEditFields(requested))
          )
            throw new Error('Contact confirmation has changed or belongs to another owner');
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
            ...contactEditFields(requested),
          },
        };
      },
      approvalSummary: (args: EditArgs) => {
        const name = args._approvedContact?.name ?? args.subject;
        if (args.newName !== undefined) return `Rename ${name} to ${args.newName} in People`;
        if (args.relationship !== undefined)
          return args.relationship
            ? `Set the relationship label for ${name} to ${args.relationship}`
            : `Clear the relationship label for ${name}`;
        return args.aliases?.length
          ? `Replace saved aliases for ${name} with ${args.aliases.join(', ')}`
          : `Clear all saved aliases for ${name}`;
      },
      execute: async (args: EditArgs, ctx) => {
        const requested = parseContactEdit(ownerChatRequest(ctx));
        const { _approvedContact: binding, refusal, ...proposed } = args;
        if (
          !requested ||
          !isDeepStrictEqual(requested, proposed) ||
          !ctx.execution ||
          !ctx.taskLeaseToken ||
          !ctx.operationId
        )
          return { ok: false, outcome: 'owner_request_required' };
        if (!binding) return { ok: false, outcome: refusal, operationId: ctx.operationId };
        const result = await people.applyEdit(
          { agentId: ctx.agentId, subject: requested.subject, binding },
          {
            taskId: ctx.taskId,
            dbToolCallId: ctx.execution.dbToolCallId,
            modelToolCallId: ctx.operationId,
            taskLeaseToken: ctx.taskLeaseToken,
          },
        );
        if (result.outcome === 'updated' && !('aliases' in requested))
          await refreshOwnerCard(ctx.agentId).catch(() => {
            // The stale projection was invalidated with the write.
          });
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
