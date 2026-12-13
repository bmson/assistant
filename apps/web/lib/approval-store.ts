import type { ApprovalRememberStore } from '@assistant/application/approvals';
import { loadConfig } from '@assistant/config';
import {
  assertPrivacyErasureFenceUnchanged,
  FirestoreApprovalPolicyRepository,
  FirestoreApprovalRepository,
  readPrivacyErasureFence,
} from '@assistant/firestore';
import { getFirestoreInstallationStore } from '@/lib/server';

export function getApprovalStore(): ApprovalRememberStore {
  const config = loadConfig();
  return {
    agentId: config.FIRESTORE_AGENT_ID,
    approvals: new FirestoreApprovalRepository(getFirestoreInstallationStore()),
  };
}

/** Owner decisions are also fenced against concurrent privacy erasure. */
export async function withApprovalDecisionStore<T>(
  run: (store: ApprovalRememberStore) => Promise<T>,
): Promise<T> {
  const config = loadConfig();
  const installationStore = getFirestoreInstallationStore();
  const fence = await readPrivacyErasureFence(installationStore, config.FIRESTORE_AGENT_ID);
  const result = await run({
    agentId: config.FIRESTORE_AGENT_ID,
    approvals: new FirestoreApprovalRepository(installationStore),
  });
  await assertPrivacyErasureFenceUnchanged(installationStore, config.FIRESTORE_AGENT_ID, fence);
  return result;
}

/** Read policies through the same authenticated installation composition. */
export function getApprovalPolicyStore() {
  const config = loadConfig();
  return {
    agentId: config.FIRESTORE_AGENT_ID,
    policies: new FirestoreApprovalPolicyRepository(getFirestoreInstallationStore()),
  };
}
