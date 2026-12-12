import {
  billingCoverageProjection,
  type ProviderBilling,
  projectBillingForMobile,
} from '@assistant/application/provider-billing';
import { getAgentReadinessSource } from '@/lib/agent-readiness-source';
import { getFirestoreMobileWorkspace } from '@/lib/firestore-mobile-workspace';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

function workspaceResponse(
  request: Request,
  payload: {
    sectionAvailability: Record<string, { status: string; version: number; message?: string }>;
  },
): Response {
  const supportsSections = request.headers.get('x-assistant-workspace-sections') === '1';
  const supportsAmountOnlyBilling = request.headers.get('x-assistant-billing-amounts') === '1';
  const unavailable = Object.values(payload.sectionAvailability).some(
    (section) => section.status !== 'available' || section.version !== 1,
  );
  // Older native clients cannot distinguish a placeholder from a genuine
  // empty list. Keep their old fail-closed response until they advertise the
  // typed per-section contract.
  if (unavailable && !supportsSections)
    return mobileJson(
      {
        error: 'A workspace section is unavailable. Update the app to view sections independently.',
      },
      { status: 503 },
    );
  const costs = (
    payload as typeof payload & { costs?: { billing?: ProviderBilling[]; [key: string]: unknown } }
  ).costs;
  if (!costs) return mobileJson(payload);
  const billing = projectBillingForMobile(costs.billing ?? [], supportsAmountOnlyBilling);
  return mobileJson({
    ...payload,
    costs: { ...costs, billing, billingCoverage: billingCoverageProjection(billing) },
  });
}

/**
 * Owner-only, native-ready projections for the secondary workspace surfaces.
 * Keep this separate from the chat bootstrap: chat needs to start immediately,
 * while these richer dashboards only load when their destination opens.
 */
export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();

  return workspaceResponse(request, await getFirestoreMobileWorkspace(getAgentReadinessSource()));
}
