import {
  type ContactEditArgs,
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

const rename =
  /^(?:(?:can|could|would) you |please )?rename (?:(?:my|the) )?saved contact ([^.!?;\n]{1,120}?) to ([^.!?;\n]{1,120}?)[.!?]?$/i;
const labelEdit =
  /^(?:(?:can|could|would) you |please )?(set|clear) (?:(?:my|the) )?saved contact ([^!?;\n]{1,120}?)['’]s relationship label(?: to ([^.!?;\n]{1,80}?))?[.!?]?$/i;
const identityLead =
  /^(?:(?:can|could|would) you |please )?(?:rename|set|clear) (?:(?:my|the) )?saved contact\b/i;
const details =
  /^(?:show(?: me)?|what are) (?:(?:my|the) )?saved details for ([^!?;\n]{1,120}?)[.!?]?$/i;

export function contactAliasChatTool(
  text: string,
): 'contacts.update' | 'contacts.aliases' | 'contacts.details' | undefined {
  const request = text.trim();
  if (explicitlyDisallowsTools(request)) return undefined;
  if (editLead.test(request) || identityLead.test(request)) return 'contacts.update';
  if (details.test(request)) return 'contacts.details';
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

export function parseContactEdit(text: string): ContactEditArgs | undefined {
  const alias = parseContactAliasEdit(text);
  if (alias) return alias;
  if (contactAliasChatTool(text) !== 'contacts.update') return undefined;
  const request = text.trim();
  const renamed = rename.exec(request);
  const label = labelEdit.exec(request);
  try {
    if (
      renamed?.[1] &&
      renamed[2] &&
      !conditional.test(renamed[1]) &&
      !conditional.test(renamed[2])
    )
      return {
        subject: normalizeContactName(renamed[1]),
        newName: normalizeContactName(renamed[2]),
      };
    if (label?.[2] && !conditional.test(label[2])) {
      const clear = label[1]?.toLowerCase() === 'clear';
      const value = label[3]?.trim();
      if (clear ? label[3] === undefined : value && !conditional.test(value))
        return { subject: normalizeContactName(label[2]), relationship: value ?? '' };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function parseContactDetailsRead(text: string) {
  if (contactAliasChatTool(text) !== 'contacts.details') return undefined;
  const name = details.exec(text.trim())?.[1];
  if (!name) return undefined;
  try {
    return { subject: normalizeContactName(name) };
  } catch {
    return undefined;
  }
}

function labelText(name: string, relationship: string) {
  return relationship
    ? `The saved relationship label for ${name} is ${relationship}.`
    : `The saved relationship label for ${name} is unset.`;
}

export function contactAliasReply(text: string, evidence: ActionEvidence[]) {
  const toolName = contactAliasChatTool(text);
  if (!toolName) return undefined;
  const edit = toolName === 'contacts.update';
  const request = edit
    ? parseContactEdit(text)
    : toolName === 'contacts.details'
      ? parseContactDetailsRead(text)
      : parseContactAliasRead(text);
  if (!request)
    return {
      text: identityLead.test(text.trim())
        ? 'Give me the full saved name and the new name or relationship label, or explicitly ask to clear the label.'
        : 'Give me the full saved name and the replacement aliases, or ask to clear the saved aliases.',
      confirmed: false,
    };
  const receipt = evidence.findLast(
    (row) => row.fromCurrentTask !== false && row.toolName === toolName,
  );
  if (edit && receipt?.status === 'denied')
    return {
      text:
        'aliases' in request ? 'I kept the saved aliases.' : 'I kept the saved contact details.',
      confirmed: false,
    };
  const result =
    receipt?.status === 'succeeded'
      ? (receipt.result as
          | {
              outcome?: string;
              ok?: boolean;
              operationId?: string;
              contact?: { id: string; name: string; aliases: string[]; relationship?: string };
            }
          | undefined)
      : undefined;
  const contact = result?.contact;
  const mutationConfirmed =
    edit &&
    result?.ok === true &&
    result.operationId &&
    (result.outcome === 'updated' || result.outcome === 'unchanged');
  if (contact && mutationConfirmed && 'newName' in request && contact.name === request.newName)
    return {
      text:
        result.outcome === 'unchanged'
          ? `That contact is already saved as ${contact.name} in People.`
          : `Renamed ${request.subject} to ${contact.name} in People.`,
      confirmed: true,
    };
  if (contact && sameContactAliasName(contact.name, request.subject)) {
    if (
      mutationConfirmed &&
      'relationship' in request &&
      typeof request.relationship === 'string' &&
      contact.relationship === request.relationship
    )
      return { text: labelText(contact.name, request.relationship), confirmed: true };
    if (
      !edit &&
      toolName === 'contacts.details' &&
      result?.outcome === 'found' &&
      typeof contact.relationship === 'string'
    ) {
      return {
        text: `Saved in People as ${contact.name}. ${labelText(contact.name, contact.relationship)}`,
        confirmed: true,
      };
    }
    if (
      (!edit && toolName === 'contacts.aliases' && result?.outcome === 'found') ||
      (mutationConfirmed &&
        'aliases' in request &&
        JSON.stringify(contact.aliases) === JSON.stringify(request.aliases))
    ) {
      const { name, aliases } = contact;
      return {
        text: aliases.length
          ? `Saved aliases for ${name}:\n${aliases.map((alias) => `- ${alias}`).join('\n')}`
          : `${name} has no saved aliases.`,
        confirmed: true,
      };
    }
  }
  const message = {
    ambiguous_contact: 'More than one person has that saved name. Which person did you mean?',
    contact_not_found: 'I couldn’t find that exact name in People. What is the full saved name?',
    alias_collision:
      'An alias on that list is already used by another saved person. Choose a different alias.',
    name_conflict: 'Another saved person already uses the requested name. Choose a different name.',
    alias_limit:
      'I couldn’t rename the person while preserving the saved aliases. Review the aliases in People first.',
    stale_target:
      'That contact changed before I could save the edit. Review the current details in People and try again.',
  } as Record<string, string>;
  return {
    text:
      message[result?.outcome ?? ''] ?? 'I couldn’t verify the saved contact details in People.',
    confirmed: false,
  };
}
