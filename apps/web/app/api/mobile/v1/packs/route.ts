import { readBoundedJson } from '@assistant/application/http-body';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreSituationPackMutationRepository,
  FirestoreSituationPackReadRepository,
} from '@assistant/firestore';
import { getAgentIdentity, getFirestoreInstallationStore } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) return mobileJson({ error: problems.join('; ') }, { status: 503 });
  const repository = new FirestoreSituationPackReadRepository(getFirestoreInstallationStore());
  return mobileJson(await repository.overview(config.FIRESTORE_AGENT_ID));
}

export async function POST(request: Request) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) return mobileJson({ error: problems.join('; ') }, { status: 503 });
  const agent = await getAgentIdentity();
  if (!agent.id || agent.id !== config.FIRESTORE_AGENT_ID)
    return mobileJson({ ok: false, error: 'Owner unavailable.' }, { status: 404 });

  const parsed = await readBoundedJson(request, 32_000, 10_000);
  if (!parsed.ok) {
    return mobileJson(
      {
        ok: false,
        error: parsed.status === 413 ? 'Pack command is too large.' : parsed.error,
      },
      { status: parsed.status },
    );
  }
  const repository = new FirestoreSituationPackMutationRepository(
    getFirestoreInstallationStore(),
    agent.id,
  );
  const result = await repository.command(parsed.value, { ownerConfirmed: true });
  return mobileJson(result, { status: result.ok ? 200 : 409 });
}
