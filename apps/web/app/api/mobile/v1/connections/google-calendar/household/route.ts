import {
  HouseholdCalendarConflict,
  householdCalendarClearBindings,
  householdCalendarPreview,
  householdCalendarSave,
  householdCalendarSaveRole,
} from '@assistant/application/google-household-calendar';
import { readBoundedJson } from '@assistant/application/http-body';
import { loadConfig } from '@assistant/config';
import { getGoogleHouseholdCalendarService } from '@/lib/google-calendar-connection-runtime';
import { householdCalendarConsentRuntime } from '@/lib/server';
import { authenticateMobileOwner, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

function unavailable(error: unknown) {
  if (error instanceof HouseholdCalendarConflict)
    return mobileJson({ state: 'changed' }, { status: 409 });
  return mobileJson({ state: 'unavailable' }, { status: 503 });
}

function capabilities(request: Request) {
  const version = request.headers.get('x-assistant-household-calendar-version');
  const attribution = loadConfig().GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED;
  return [
    version === '2' || version === '3' || version === '4',
    attribution && (version === '3' || version === '4'),
    attribution && version === '4',
  ] as const;
}

// Keep sharing status independent from B2's own-calendar classification and preview.
async function setupResponse(setup: object, ownerId: string) {
  try {
    const sharing = await householdCalendarConsentRuntime(ownerId);
    if (!sharing) return mobileJson(setup);
    const { grant, agenda, briefing } = await sharing.ownerSettings();
    const status = (entry: typeof grant) => ({
      state: entry?.visibility ?? 'off',
      calendar: entry?.label ?? null,
    });
    return mobileJson({
      ...setup,
      participantSharing: { ...status(grant), agenda: status(agenda), briefing: status(briefing) },
    });
  } catch {
    return mobileJson({ ...setup, participantSharing: { state: 'unavailable' } });
  }
}

export async function GET(request: Request): Promise<Response> {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  const query = new URL(request.url).searchParams;
  try {
    const service = getGoogleHouseholdCalendarService();
    if (capabilities(request)[2] && query.get('householdRoles') === '1')
      return mobileJson(await service.roleSetup(owner.ownerId));
    if (!query.has('timeMin') && !query.has('timeMax'))
      return setupResponse(
        await service.setup(owner.ownerId, ...capabilities(request)),
        owner.ownerId,
      );
    const preview = householdCalendarPreview.safeParse({
      timeMin: query.get('timeMin'),
      timeMax: query.get('timeMax'),
      connectionId: query.get('connectionId'),
      revision: query.get('revision'),
    });
    if (!preview.success) return mobileJson({ error: 'Invalid preview window' }, { status: 400 });
    return mobileJson(await service.preview(owner.ownerId, preview.data, ...capabilities(request)));
  } catch (error) {
    return unavailable(error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  const body = await readBoundedJson(request);
  if (!body.ok) return mobileJson({ error: body.error }, { status: body.status });
  const [supportsExtended, supportsBindings, supportsDriver] = capabilities(request);
  const role = supportsDriver ? householdCalendarSaveRole.safeParse(body.value) : undefined;
  if (role?.success) {
    try {
      return mobileJson(
        await getGoogleHouseholdCalendarService().saveRole(owner.ownerId, role.data),
      );
    } catch (error) {
      return unavailable(error);
    }
  }
  const clear = supportsBindings ? householdCalendarClearBindings.safeParse(body.value) : undefined;
  if (clear?.success && (!clear.data.driverOnly || supportsDriver)) {
    try {
      return mobileJson(
        await getGoogleHouseholdCalendarService().clearBindings(
          owner.ownerId,
          clear.data,
          supportsExtended,
          supportsDriver,
        ),
      );
    } catch (error) {
      return unavailable(error);
    }
  }
  const input = householdCalendarSave.safeParse(body.value);
  if (!input.success) return mobileJson({ error: 'Invalid classifications' }, { status: 400 });
  try {
    return setupResponse(
      await getGoogleHouseholdCalendarService().save(
        owner.ownerId,
        input.data,
        ...capabilities(request),
      ),
      owner.ownerId,
    );
  } catch (error) {
    return unavailable(error);
  }
}
