import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleCommandRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  type ContactPhoneImport,
  isContactIdentityRevision,
  normalizeSelectedContactPhone,
} from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  assertPostgresInstallationOwner,
  getDb,
  getFirestoreInstallationStore,
  postgresContactPhoneImport,
} from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Context = { params: Promise<{ id: string }> };

async function execute(input: ContactPhoneImport) {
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
    ).importContactPhone(input);
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return mobileJson(result);
  }
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db);
  return mobileJson(await postgresContactPhoneImport(db, ownerId, input));
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const body = await readMobileMutationBody(request, [
    'operationId',
    'phone',
    'destinationId',
    'expectedContactRevision',
  ]);
  if (!body.ok) return body.response;
  const { operationId, destinationId, expectedContactRevision } = body.value;
  const phone =
    typeof body.value.phone === 'string' ? normalizeSelectedContactPhone(body.value.phone) : null;
  if (
    !UUID_RE.test(contactId) ||
    destinationId !== contactId ||
    typeof operationId !== 'string' ||
    !UUID_RE.test(operationId) ||
    !phone ||
    !isContactIdentityRevision(expectedContactRevision)
  )
    return mobileJson(
      { error: 'Choose a valid international phone number and review the destination.' },
      { status: 400 },
    );
  return execute({
    contactId,
    operationId: operationId.toLowerCase(),
    selection: { phone, expectedContactRevision },
  });
}

export async function GET(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const operationId = new URL(request.url).searchParams.get('operationId');
  if (!UUID_RE.test(contactId) || !operationId || !UUID_RE.test(operationId))
    return mobileJson({ error: 'Invalid phone import.' }, { status: 400 });
  return execute({ contactId, operationId: operationId.toLowerCase() });
}
