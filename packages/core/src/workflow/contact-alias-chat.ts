import {
  normalizeContactAliases,
  normalizeContactName,
  sameContactAliasName,
} from '@assistant/persistence';
import { explicitlyDisallowsTools } from './conversation-local-context.js';
import type { ActionEvidence } from './response-contract.js';

const editLead =
  /^(?:(?:can|could|would) you |please )?(?:replace|clear) (?:(?:my|the) )?saved aliases\b/i;
const replace =
  /^(?:(?:can|could|would) you |please )?replace (?:(?:my|the) )?saved aliases for ([^.!?;\n]{1,120}?) with ([^!?;\n]+?)[.!?]?$/i;
const clear =
  /^(?:(?:can|could|would) you |please )?clear (?:(?:my|the) )?saved aliases for ([^.!?;\n]{1,120}?)[.!?]?$/i;
const read =
  /^(?:(?:what are|show(?: me)?|list) )(?:(?:my|the) )?saved aliases for ([^.!?;\n]{1,120}?)[.!?]?$/i;
const conditional =
  /\b(?:if|unless|provided that|and then|(?:and|then) (?:clear|replace|rename|remove|delete|send|update)|as long as|only when)\b/i;

export function contactAliasChatTool(
  text: string,
): 'contacts.update' | 'contacts.aliases' | undefined {
  const request = text.trim();
  if (explicitlyDisallowsTools(request)) return undefined;
  if (editLead.test(request)) return 'contacts.update';
  if (read.test(request)) return 'contacts.aliases';
  return undefined;
}

export function parseContactAliasEdit(text: string) {
  if (contactAliasChatTool(text) !== 'contacts.update') return undefined;
  const request = text.trim();
  const replacement = replace.exec(request);
  const subject = replacement?.[1] ?? clear.exec(request)?.[1];
  if (!subject || conditional.test(subject)) return undefined;
  try {
    const name = normalizeContactName(subject);
    if (!replacement) return { subject: name, aliases: [] as string[] };
    const list = replacement[2];
    if (
      !list ||
      conditional.test(list) ||
      /\.(?:\s|$).*\b(?:delete|clear|replace|send|rename)\b/i.test(list)
    )
      return undefined;
    const aliases = normalizeContactAliases(list.split(','), name);
    return aliases.length ? { subject: name, aliases } : undefined;
  } catch {
    return undefined;
  }
}

export function parseContactAliasRead(text: string) {
  if (contactAliasChatTool(text) !== 'contacts.aliases') return undefined;
  const name = read.exec(text.trim())?.[1];
  if (!name) return undefined;
  try {
    return { subject: normalizeContactName(name) };
  } catch {
    return undefined;
  }
}

export function contactAliasReply(text: string, evidence: ActionEvidence[]) {
  const toolName = contactAliasChatTool(text);
  if (!toolName) return undefined;
  const edit = toolName === 'contacts.update';
  const request = edit ? parseContactAliasEdit(text) : parseContactAliasRead(text);
  if (!request)
    return {
      text: 'Give me the full saved name and the replacement aliases, or ask to clear the saved aliases.',
      confirmed: false,
    };
  const receipt = evidence.findLast(
    (row) => row.fromCurrentTask !== false && row.toolName === toolName,
  );
  if (edit && receipt?.status === 'denied')
    return { text: 'I kept the saved aliases.', confirmed: false };
  const result =
    receipt?.status === 'succeeded'
      ? (receipt.result as
          | {
              outcome?: string;
              ok?: boolean;
              operationId?: string;
              contact?: { id: string; name: string; aliases: string[] };
            }
          | undefined)
      : undefined;
  if (
    result?.contact &&
    sameContactAliasName(result.contact.name, request.subject) &&
    (edit
      ? result.ok === true &&
        result.operationId &&
        (result.outcome === 'updated' || result.outcome === 'unchanged') &&
        'aliases' in request &&
        JSON.stringify(result.contact.aliases) === JSON.stringify(request.aliases)
      : result.outcome === 'found')
  ) {
    const { name, aliases } = result.contact;
    return {
      text: aliases.length
        ? `Saved aliases for ${name}:\n${aliases.map((alias) => `- ${alias}`).join('\n')}`
        : `${name} has no saved aliases.`,
      confirmed: true,
    };
  }
  const message = {
    ambiguous_contact: 'More than one person has that saved name. Which person did you mean?',
    contact_not_found: 'I couldn’t find that exact name in People. What is the full saved name?',
    alias_collision:
      'An alias on that list is already used by another saved person. Choose a different alias.',
    stale_target:
      'That person changed before I could update the aliases. Review the current aliases and try again.',
  } as Record<string, string>;
  return {
    text: message[result?.outcome ?? ''] ?? 'I couldn’t verify the saved aliases in People.',
    confirmed: false,
  };
}
