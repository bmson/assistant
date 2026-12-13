import { normalizeContactAliases, normalizeContactName } from './contact-names.js';
import type { OwnerChatWriteOperation, OwnerChatWriteReceipt } from './owner-chat-write.js';
import { savedContactRelationshipLabel } from './profile-contact-relationship.js';

export interface ContactAliasSnapshot {
  id: string;
  name: string;
  aliases: string[];
  relationship: string;
  revision: string;
}

export type ContactEditFields =
  | { aliases: string[] }
  | { newName: string }
  | { relationship: string };

export type ContactEditArgs = { subject: string } & ContactEditFields;

export type ContactAliasApproval = {
  agentId: string;
  contactId: string;
  name: string;
  expectedVersion: string;
} & ContactEditFields;

export type ContactAliasUnresolved =
  | 'ambiguous_contact'
  | 'contact_not_found'
  | 'lookup_unavailable';
export type ContactAliasLookup =
  | { outcome: 'found'; contact: ContactAliasSnapshot }
  | { outcome: ContactAliasUnresolved };
export type ContactAliasEditResult =
  | {
      outcome: 'updated' | 'unchanged';
      contact: Omit<ContactAliasSnapshot, 'revision' | 'relationship'> & { relationship?: string };
    }
  | {
      outcome:
        | ContactAliasUnresolved
        | 'alias_collision'
        | 'stale_target'
        | 'name_conflict'
        | 'alias_limit';
    };

export interface ContactAliasChatRepository {
  findCanonical(input: { agentId: string; subject: string }): Promise<ContactAliasLookup>;
  applyEdit(
    input: { agentId: string; subject: string; binding: ContactAliasApproval },
    operation: OwnerChatWriteOperation,
  ): Promise<OwnerChatWriteReceipt<ContactAliasEditResult>>;
}

export function sameContactAliasName(saved: string, requested: string): boolean {
  return (
    normalizeContactName(saved).toLocaleLowerCase() ===
    normalizeContactName(requested).toLocaleLowerCase()
  );
}

export function contactAliasCollision(
  requested: readonly string[],
  others: readonly { name: string; aliases: string[] }[],
): boolean {
  return requested.some((alias) =>
    others.some((row) =>
      [row.name, ...row.aliases].some((name) => sameContactAliasName(name, alias)),
    ),
  );
}

export function contactEditFields(edits: ContactEditFields): ContactEditFields {
  if ('aliases' in edits) return { aliases: edits.aliases };
  if ('newName' in edits) return { newName: edits.newName };
  return { relationship: edits.relationship };
}

export function isContactAliasApproval(value: unknown): value is ContactAliasApproval {
  const row = value as (Partial<ContactAliasApproval> & Record<string, unknown>) | null;
  if (
    !row ||
    typeof row.agentId !== 'string' ||
    typeof row.contactId !== 'string' ||
    typeof row.name !== 'string' ||
    typeof row.expectedVersion !== 'string'
  )
    return false;
  return (
    [
      Array.isArray(row.aliases) && row.aliases.every((entry) => typeof entry === 'string'),
      typeof row.newName === 'string',
      typeof row.relationship === 'string',
    ].filter(Boolean).length === 1
  );
}

type ContactEditPatch = Partial<Pick<ContactAliasSnapshot, 'name' | 'aliases' | 'relationship'>> & {
  identityAuthority?: 'owner';
};

/** Compute a single-field edit from the revision-bound contact. Rename retains the previous name as an alias. */
export function contactEditProjection(
  current: Omit<ContactAliasSnapshot, 'revision'> & {
    identityAuthority?: 'inferred' | 'owner' | null;
  },
  fields: ContactEditFields,
  others: { name: string; aliases: string[] }[],
): ContactAliasEditResult & { patch?: ContactEditPatch } {
  const { id, name, aliases, relationship } = current;
  if ('relationship' in fields) {
    const label = savedContactRelationshipLabel(fields.relationship);
    const contact = { id, name, aliases, relationship: label };
    return label === relationship
      ? { outcome: 'unchanged', contact }
      : { outcome: 'updated', contact, patch: { relationship: label } };
  }
  if ('aliases' in fields) {
    if (contactAliasCollision(fields.aliases, others)) return { outcome: 'alias_collision' };
    const contact = { id, name, aliases: fields.aliases };
    return JSON.stringify(aliases) === JSON.stringify(fields.aliases)
      ? { outcome: 'unchanged', contact }
      : {
          outcome: 'updated',
          contact,
          patch: { aliases: fields.aliases, identityAuthority: 'owner' },
        };
  }

  const { newName } = fields;
  if (contactAliasCollision([newName], others)) return { outcome: 'name_conflict' };
  const changedName = !sameContactAliasName(name, newName);
  if (changedName && contactAliasCollision([name], others)) return { outcome: 'alias_collision' };
  let renamedAliases: string[];
  try {
    renamedAliases = normalizeContactAliases(changedName ? [...aliases, name] : aliases, newName);
  } catch {
    return { outcome: 'alias_limit' };
  }
  const contact = { id, name: newName, aliases: renamedAliases, relationship };
  if (name === newName && current.identityAuthority === 'owner')
    return { outcome: 'unchanged', contact };
  return {
    outcome: 'updated',
    contact,
    patch: { name: newName, aliases: renamedAliases, identityAuthority: 'owner' },
  };
}
