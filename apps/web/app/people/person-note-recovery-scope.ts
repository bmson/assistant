import { createHmac } from 'node:crypto';
import { isValidFormSessionScope } from '@/app/auth-form-session-scope';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Stable in-memory component partition, not an authorization token or a new
 * auth generation. It is intentionally independent of whether fresh issuance
 * currently exists so same-owner pending recovery survives a bounded read miss.
 */
export function personNoteRecoveryPartition(input: {
  authSecret: string | undefined;
  ownerEmail: string | undefined;
  ownerId: string | null;
  formSessionScope: unknown;
  workspaceId: string;
  firestoreProject: string;
  firestoreDatabaseId: string;
}): string | null {
  const email = input.ownerEmail?.trim().toLowerCase();
  const ownerId = input.ownerId;
  if (
    !input.authSecret ||
    !email ||
    !ownerId ||
    !UUID.test(ownerId) ||
    !isValidFormSessionScope(input.formSessionScope) ||
    !input.workspaceId ||
    !input.firestoreProject ||
    !input.firestoreDatabaseId
  )
    return null;

  const serverScope = [
    'firestore',
    input.firestoreProject,
    input.firestoreDatabaseId,
    input.workspaceId,
  ];
  return createHmac('sha256', input.authSecret)
    .update(JSON.stringify([email, ownerId.toLowerCase(), input.formSessionScope, serverScope]))
    .digest('hex');
}
