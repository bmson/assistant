import {
  type ContactAnniversaryImport,
  importSelectedContactAnniversary,
  validContactAnniversary,
} from '@assistant/application/profile';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { isContactIdentityRevision } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getFirestoreInstallationStore } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Context = { params: Promise<{ id: string }> };

async function execute(input: ContactAnniversaryImport) {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const store = getFirestoreInstallationStore();
  const ownerId = config.FIRESTORE_AGENT_ID;
  const fence = await readPrivacyErasureFence(store, ownerId);
  const result = await importSelectedContactAnniversary(
    new FirestoreProfilePeopleReadRepository(store, ownerId),
    new FirestoreProfileOccasionCommandRepository(store, ownerId),
    input,
  );
  await assertPrivacyErasureFenceUnchanged(store, ownerId, fence);
  return mobileJson(result);
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const config = loadConfig();
  if (config.ASSISTANT_RELEASE_WRITES_PAUSED || config.RESTORE_REHEARSAL)
    return mobileJson({ outcome: 'unavailable' }, { status: 503 });
  const { id: contactId } = await params;
  const body = await readMobileMutationBody(request, [
    'operationId',
    'month',
    'day',
    'year',
    'expectedContactRevision',
    'destinationId',
  ]);
  if (!body.ok) return body.response;
  const { operationId, month, day, year, expectedContactRevision, destinationId } = body.value;
  if (
    !UUID_RE.test(contactId) ||
    destinationId !== contactId ||
    !isContactIdentityRevision(expectedContactRevision) ||
    typeof operationId !== 'string' ||
    !UUID_RE.test(operationId) ||
    typeof month !== 'number' ||
    typeof day !== 'number' ||
    (year !== null && typeof year !== 'number') ||
    !validContactAnniversary({ month, day, year })
  )
    return mobileJson(
      {
        error: 'Choose a valid anniversary and destination. Leave the year blank if it is unknown.',
      },
      { status: 400 },
    );
  return execute({
    contactId,
    operationId: operationId.toLowerCase(),
    selection: { month, day, year, expectedContactRevision },
  });
}

export async function GET(request: Request, { params }: Context): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id: contactId } = await params;
  const operationId = new URL(request.url).searchParams.get('operationId');
  if (!UUID_RE.test(contactId) || !operationId || !UUID_RE.test(operationId))
    return mobileJson({ error: 'Invalid anniversary import.' }, { status: 400 });
  return execute({ contactId, operationId: operationId.toLowerCase() });
}
