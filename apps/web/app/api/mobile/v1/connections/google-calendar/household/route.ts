import {
  HouseholdCalendarConflict,
  householdCalendarClearBindings,
  householdCalendarOnCallSave,
  householdCalendarOnCallWindow,
  householdCalendarPreview,
  householdCalendarSave,
  householdCalendarSaveRole,
} from '@assistant/application/google-household-calendar';
import { readBoundedJson } from '@assistant/application/http-body';
import { SchoolRhythmChanged } from '@assistant/application/school-rhythm';
import { loadConfig } from '@assistant/config';
import {
  careWeekStart,
  schoolChildId,
  schoolRhythmInput,
  WeeklyCarePlanChanged,
  weeklyCarePlanInput,
} from '@assistant/persistence';
import { z } from 'zod';
import { getGoogleHouseholdCalendarService } from '@/lib/google-calendar-connection-runtime';
import {
  getSchoolRhythmService,
  getWeeklyCarePlanService,
  householdCalendarConsentRuntime,
} from '@/lib/server';
import { authenticateMobileOwner, mobileJson, mobileUnauthorized } from '@/mobile-auth';

const schoolMutation = z
  .object({
    schoolChildId,
    expectedRevision: z.string().uuid().nullable(),
    expectedAuthority: z.string().max(110).nullable(),
    settings: schoolRhythmInput.nullable(),
  })
  .strict();

const careMutation = z
  .object({
    schoolChildId,
    careWeek: careWeekStart,
    expectedRevision: z.string().uuid().nullable(),
    schoolRevision: z.string().uuid().nullable(),
    days: weeklyCarePlanInput.nullable(),
  })
  .strict();

export const dynamic = 'force-dynamic';

function unavailable(error: unknown) {
  if (
    error instanceof HouseholdCalendarConflict ||
    error instanceof SchoolRhythmChanged ||
    error instanceof WeeklyCarePlanChanged
  )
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
    version === '4' && request.headers.get('x-assistant-on-call-rota-version') === '1',
  ] as const;
}

// Keep sharing status independent from B2's own-calendar classification and preview.
async function sharingStatus(ownerId: string) {
  try {
    const sharing = await householdCalendarConsentRuntime(ownerId);
    if (!sharing) return {};
    const { grant, agenda, briefing, coverage } = await sharing.ownerSettings();
    const status = (entry: typeof grant) => ({
      state: entry?.visibility ?? 'off',
      calendar: entry?.label ?? null,
    });
    return {
      participantSharing: {
        ...status(grant),
        agenda: status(agenda),
        briefing: status(briefing),
        coverage: status(coverage),
      },
    };
  } catch {
    return { participantSharing: { state: 'unavailable' } };
  }
}

async function setupResponse(setup: object, ownerId: string) {
  return mobileJson({ ...setup, ...(await sharingStatus(ownerId)) });
}

export async function GET(request: Request): Promise<Response> {
  const owner = await authenticateMobileOwner(request);
  if (!owner) return mobileUnauthorized();
  const query = new URL(request.url).searchParams;
  if (query.get('sharing') === '1') return mobileJson(await sharingStatus(owner.ownerId));
  try {
    if (query.has('schoolChildId')) {
      if (!capabilities(request)[2]) return mobileJson({ state: 'unavailable' }, { status: 404 });
      const child = schoolChildId.safeParse(query.get('schoolChildId'));
      if (!child.success) return mobileJson({ error: 'Invalid child' }, { status: 400 });
      if (query.has('careWeek')) {
        const week = careWeekStart.safeParse(query.get('careWeek'));
        if (!week.success) return mobileJson({ error: 'Invalid care week' }, { status: 400 });
        return mobileJson(
          await getWeeklyCarePlanService().setup(owner.ownerId, child.data, week.data),
        );
      }
      return mobileJson(await getSchoolRhythmService().setup(owner.ownerId, child.data));
    }
    const service = getGoogleHouseholdCalendarService();
    if (query.get('onCall') === '1') {
      if (!capabilities(request)[3]) return mobileJson({ state: 'unavailable' }, { status: 404 });
      const window = householdCalendarOnCallWindow.safeParse({
        timeMin: query.get('timeMin'),
        timeMax: query.get('timeMax'),
      });
      if (!window.success) return mobileJson({ error: 'Invalid rota window' }, { status: 400 });
      const result = await service.readOnCall(owner.ownerId, window.data);
      if (result.state !== 'ready') return mobileJson({ state: result.state });
      return mobileJson({
        state: result.state,
        timeZone: result.timeZone,
        window: result.window,
        revision: result.binding.revision,
        calendarId: result.binding.calendarId,
        expiresAt: result.expiresAt,
        shifts: result.shifts,
      });
    }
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
  const [supportsExtended, supportsBindings, supportsDriver, supportsOnCall] =
    capabilities(request);
  if (body.value && typeof body.value === 'object' && 'onCallCalendarId' in body.value) {
    if (!supportsOnCall) return mobileJson({ state: 'unavailable' }, { status: 404 });
    const input = householdCalendarOnCallSave.safeParse(body.value);
    if (!input.success) return mobileJson({ error: 'Invalid rota selection' }, { status: 400 });
    try {
      return mobileJson(
        await getGoogleHouseholdCalendarService().saveOnCall(owner.ownerId, input.data),
      );
    } catch (error) {
      return unavailable(error);
    }
  }
  if (body.value && typeof body.value === 'object' && 'schoolChildId' in body.value) {
    if (!supportsDriver) return mobileJson({ state: 'unavailable' }, { status: 404 });
    if ('careWeek' in body.value) {
      const care = careMutation.safeParse(body.value);
      if (!care.success) return mobileJson({ error: 'Invalid weekly care plan' }, { status: 400 });
      try {
        const { schoolChildId, careWeek, expectedRevision, schoolRevision, days } = care.data;
        return mobileJson(
          await getWeeklyCarePlanService().save(
            owner.ownerId,
            schoolChildId,
            careWeek,
            expectedRevision,
            schoolRevision,
            days,
          ),
        );
      } catch (error) {
        return unavailable(error);
      }
    }
    const school = schoolMutation.safeParse(body.value);
    if (!school.success)
      return mobileJson({ error: 'Invalid school hours or adjustments' }, { status: 400 });
    try {
      const { schoolChildId: childId, expectedRevision, expectedAuthority, settings } = school.data;
      return mobileJson(
        await getSchoolRhythmService().save(
          owner.ownerId,
          childId,
          expectedRevision,
          expectedAuthority,
          settings,
        ),
      );
    } catch (error) {
      return unavailable(error);
    }
  }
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
