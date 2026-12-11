import { importSelectedContactBirthday } from '@assistant/application/profile';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { type ContactBirthdayImport, validBirthdayDate } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import {
  assertPostgresInstallationOwner,
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
  getDb,
  getFirestoreInstallationStore,
} from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Context = { params: Promise<{ id: string }> };

async function execute(input: ContactBirthdayImport) {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const store = getFirestoreInstallationStore();
    const ownerId = config.FIRESTORE_AGENT_ID;
    const fence = await readPrivacyErasureFence(store, ownerId);
    const result = await importSelectedContactBirthday(
      new FirestoreProfilePeopleReadRepository(store, ownerId),
      new FirestoreProfileOccasionCommandRepository(store, ownerId),
      input,
    );
    await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
    return mobileJson(result);
  }
  const db = getDb();
  const ownerId = await assertPostgresInstallationOwner(db);
  return mobileJson(
    await importSelectedContactBirthday(
      createPostgresProfilePeopleReadRepository(db, ownerId),
      createPostgresFamilyOccasionWriter(db, ownerId),
      input,
    ),
  );
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const body = await readMobileMutationBody(request, ['operationId', 'month', 'day', 'year']);
  if (!body.ok) return body.response;
  const { operationId, month, day, year } = body.value;
  if (
    !UUID_RE.test(contactId) ||
    typeof operationId !== 'string' ||
    !UUID_RE.test(operationId) ||
    typeof month !== 'number' ||
    typeof day !== 'number' ||
    (year !== null && typeof year !== 'number') ||
    !validBirthdayDate({ month, day, year }, new Date())
  )
    return mobileJson(
      { error: 'Choose a valid birthday and destination. Leave the year blank if it is unknown.' },
      { status: 400 },
    );
  return execute({ contactId, operationId: operationId.toLowerCase(), date: { month, day, year } });
}

export async function GET(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const operationId = new URL(request.url).searchParams.get('operationId');
  if (!UUID_RE.test(contactId) || !operationId || !UUID_RE.test(operationId))
    return mobileJson({ error: 'Invalid birthday import.' }, { status: 400 });
  return execute({ contactId, operationId: operationId.toLowerCase() });
}
