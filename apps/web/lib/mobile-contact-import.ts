import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleCommandRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  type ContactFieldImport,
  type ContactFieldImportResult,
  type ContactImportKind,
  isContactIdentityRevision,
  normalizeSelectedContactField,
} from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  assertPostgresInstallationOwner,
  getDb,
  getFirestoreInstallationStore,
  postgresContactFieldImport,
} from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type ContactImportRouteContext = { params: Promise<{ id: string }> };

function reply(kind: ContactImportKind, result: ContactFieldImportResult) {
  if (!('value' in result)) return mobileJson(result);
  const { value, ...receipt } = result;
  return mobileJson({ ...receipt, [kind]: value });
}

async function execute(input: ContactFieldImport) {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    const ownerId = config.FIRESTORE_AGENT_ID;
    const fence = await readPrivacyErasureFence(store, ownerId);
    const result = await new FirestoreProfilePeopleCommandRepository(
      store,
      ownerId,
    ).importContactField(input);
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return reply(input.kind, result);
  }
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db);
  return reply(input.kind, await postgresContactFieldImport(db, ownerId, input));
}

export async function saveContactField(
  kind: ContactImportKind,
  request: Request,
  { params }: ContactImportRouteContext,
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const body = await readMobileMutationBody(request, [
    'operationId',
    kind,
    'destinationId',
    'expectedContactRevision',
  ]);
  if (!body.ok) return body.response;
  const { operationId, destinationId, expectedContactRevision } = body.value;
  const raw = body.value[kind];
  const value = typeof raw === 'string' ? normalizeSelectedContactField(kind, raw) : null;
  if (
    !UUID_RE.test(contactId) ||
    destinationId !== contactId ||
    typeof operationId !== 'string' ||
    !UUID_RE.test(operationId) ||
    !value ||
    !isContactIdentityRevision(expectedContactRevision)
  )
    return mobileJson(
      {
        error:
          kind === 'phone'
            ? 'Choose a valid international phone number and review the destination.'
            : 'Choose one valid email address and review the destination.',
      },
      { status: 400 },
    );
  return execute({
    kind,
    contactId,
    operationId: operationId.toLowerCase(),
    selection: { value, expectedContactRevision },
  });
}

export async function readContactField(
  kind: ContactImportKind,
  request: Request,
  { params }: ContactImportRouteContext,
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const operationId = new URL(request.url).searchParams.get('operationId');
  if (!UUID_RE.test(contactId) || !operationId || !UUID_RE.test(operationId))
    return mobileJson(
      { error: kind === 'phone' ? 'Invalid phone import.' : 'Invalid email import.' },
      { status: 400 },
    );
  return execute({ kind, contactId, operationId: operationId.toLowerCase() });
}
