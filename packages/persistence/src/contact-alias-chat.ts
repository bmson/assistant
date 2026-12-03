import { normalizeContactName } from './contact-names.js';
import type { OwnerChatWriteOperation, OwnerChatWriteReceipt } from './owner-chat-write.js';

export interface ContactAliasSnapshot {
  id: string;
  name: string;
  aliases: string[];
  revision: string;
}

export interface ContactAliasApproval {
  agentId: string;
  contactId: string;
  name: string;
  expectedVersion: string;
  aliases: string[];
}

export type ContactAliasUnresolved =
  | 'ambiguous_contact'
  | 'contact_not_found'
  | 'lookup_unavailable';
export type ContactAliasLookup =
  | { outcome: 'found'; contact: ContactAliasSnapshot }
  | { outcome: ContactAliasUnresolved };
export type ContactAliasEditResult =
  | { outcome: 'updated' | 'unchanged'; contact: Omit<ContactAliasSnapshot, 'revision'> }
  | { outcome: ContactAliasUnresolved | 'alias_collision' | 'stale_target' };

export interface ContactAliasChatRepository {
  findCanonical(input: { agentId: string; subject: string }): Promise<ContactAliasLookup>;
  applyAliases(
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

export function isContactAliasApproval(value: unknown): value is ContactAliasApproval {
  const row = value as Partial<ContactAliasApproval> | null;
  return Boolean(
    row &&
      typeof row.agentId === 'string' &&
      typeof row.contactId === 'string' &&
      typeof row.name === 'string' &&
      typeof row.expectedVersion === 'string' &&
      Array.isArray(row.aliases) &&
      row.aliases.every((entry) => typeof entry === 'string'),
  );
}
