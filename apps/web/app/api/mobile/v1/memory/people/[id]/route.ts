import {
  deletePerson,
  getConfirmedPersonOccasions,
  getPersonProfile,
  mergePeople,
  updatePersonIdentity,
} from '@assistant/application/profile';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreProfilePeopleReadRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import {
  deleteFirestorePerson,
  getFirestoreProfileCommands,
  mergeFirestorePeople,
  recompileFirestoreProfileCard,
} from '@/lib/firestore-profile-commands';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getDb, getFirestoreInstallationStore } from '@/lib/server';
import {
  authenticateMobileOwner,
  isMobileAuthed,
  mobileJson,
  mobileUnauthorized,
} from '@/mobile-auth';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const occasionsOnly = new URL(request.url).searchParams.get('view') === 'occasions';
  const owner = occasionsOnly ? await authenticateMobileOwner(request) : null;
  if (!(occasionsOnly ? owner : await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid person id' }, { status: 400 });
  const config = loadConfig();
  let reads: Parameters<typeof getPersonProfile>[0];
  let store: ReturnType<typeof getFirestoreInstallationStore> | null = null;
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    store = getFirestoreInstallationStore();
    reads = new FirestoreProfilePeopleReadRepository(store, config.FIRESTORE_AGENT_ID);
  } else reads = getDb();
  if (owner) {
    try {
      const fence = store ? await readPrivacyErasureFence(store, owner.ownerId) : null;
      const result = await getConfirmedPersonOccasions(reads, owner.ownerId, id);
      if (store) await assertPrivacyErasureFenceUnchanged(store, owner.ownerId, fence);
      return result
        ? mobileJson(result)
        : mobileJson({ error: 'person not found' }, { status: 404 });
    } catch {
      return mobileJson({ error: 'Occasions unavailable' }, { status: 503 });
    }
  }
  const profile = await getPersonProfile(reads, id);
  return profile ? mobileJson(profile) : mobileJson({ error: 'person not found' }, { status: 404 });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid person id' }, { status: 400 });
  const mutationBody = await readMobileMutationBody(request, [
    'action',
    'aliases',
    'expectedContactRevision',
    'name',
    'relationship',
    'targetId',
  ]);
  if (!mutationBody.ok) return mutationBody.response;
  const body = mutationBody.value as Record<string, unknown> | null;
  if (!body || Array.isArray(body)) {
    return mobileJson({ error: 'invalid person body' }, { status: 400 });
  }
  if (
    typeof body.name !== 'string' ||
    typeof body.aliases !== 'string' ||
    (body.relationship !== undefined && typeof body.relationship !== 'string')
  )
    return mobileJson({ error: 'invalid person body' }, { status: 400 });
  const config = loadConfig();
  const commands = config.PERSISTENCE_DRIVER === 'firestore' ? getFirestoreProfileCommands() : null;
  const identity = await updatePersonIdentity(
    commands?.people ?? getDb(),
    id,
    body.name,
    body.aliases,
    typeof body.expectedContactRevision === 'string' ? body.expectedContactRevision : undefined,
    typeof body.relationship === 'string' ? body.relationship : undefined,
  );
  if (identity.error) {
    if (identity.code === 'review_required')
      return mobileJson({ error: 'review_required' }, { status: 428 });
    if (identity.code === 'conflict') return mobileJson({ error: 'conflict' }, { status: 409 });
    if (identity.code === 'not_found') return mobileJson({ error: 'not_found' }, { status: 404 });
    return mobileJson({ error: identity.error }, { status: 400 });
  }
  let refreshPending = identity.refreshPending ?? false;
  if (commands) {
    try {
      await recompileFirestoreProfileCard(commands);
    } catch {
      refreshPending = true;
    }
  }
  return mobileJson({ ok: true, ...(refreshPending ? { refreshPending: true } : {}) });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid person id' }, { status: 400 });
  const mutationBody = await readMobileMutationBody(request, ['action', 'targetId']);
  if (!mutationBody.ok) return mutationBody.response;
  const body = mutationBody.value as {
    action?: unknown;
    targetId?: unknown;
  } | null;
  if (
    body?.action !== 'merge' ||
    typeof body.targetId !== 'string' ||
    !UUID_RE.test(body.targetId)
  ) {
    return mobileJson({ error: 'action must be merge with a valid targetId' }, { status: 400 });
  }
  const merged =
    loadConfig().PERSISTENCE_DRIVER === 'firestore'
      ? await mergeFirestorePeople(id, body.targetId)
      : await mergePeople(getDb(), id, body.targetId);
  return merged.error
    ? mobileJson({ error: merged.error }, { status: 409 })
    : mobileJson({ ok: true });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id } = await params;
  if (!UUID_RE.test(id)) return mobileJson({ error: 'invalid person id' }, { status: 400 });
  const result =
    loadConfig().PERSISTENCE_DRIVER === 'firestore'
      ? await deleteFirestorePerson(id)
      : await deletePerson(getDb(), id);
  return result.error
    ? mobileJson({ error: result.error }, { status: 409 })
    : mobileJson({ ok: true });
}
