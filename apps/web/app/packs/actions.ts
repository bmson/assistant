'use server';

import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreSituationPackMutationRepository,
  FirestoreSituationPackReadRepository,
} from '@assistant/firestore';
import { revalidatePath } from 'next/cache';
import { requireOwner } from '@/auth';
import { getFirestoreInstallationStore } from '@/lib/server';

export async function loadPacks() {
  await requireOwner();
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  const repository = new FirestoreSituationPackReadRepository(getFirestoreInstallationStore());
  return repository.overview(config.FIRESTORE_AGENT_ID);
}
export async function changePack(input: unknown) {
  await requireOwner();
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) return { ok: false as const, error: problems.join('; ') };
  const repository = new FirestoreSituationPackMutationRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
  const result = await repository.command(input, { ownerConfirmed: true });
  revalidatePath('/packs');
  return result;
}
