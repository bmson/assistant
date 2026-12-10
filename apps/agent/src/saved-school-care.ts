import { createHash } from 'node:crypto';
import { createSchoolRhythmService } from '@assistant/application/school-rhythm';
import {
  type CareCoverageGrants,
  type CareWeekPlan,
  careLocalInstant,
  careWeekDays,
} from '@assistant/core/proactive/care-coverage';
import {
  createPostgresSchoolRhythmRepository,
  createPostgresWeeklyCarePlanRepository,
} from '@assistant/db';
import {
  createFirestoreSchoolRhythmRepository,
  createFirestoreWeeklyCarePlanRepository,
} from '@assistant/firestore';
import {
  type BriefingSchoolPickupReader,
  canConfirmHouseholdRole,
  canShowHouseholdCalendarDetails,
  isContactIdentityRevision,
} from '@assistant/persistence';
import {
  fetchHouseholdCalendarRoster,
  personalCalendarAccountResolver,
} from '@assistant/tools/modules/google';
import type { OwnerCareSources } from './care-coverage.js';
import type { AgentDeps } from './deps.js';
import {
  briefingSchoolDate,
  readSchoolDismissalDay,
  readSchoolDismissalWeek,
  schoolWeekDates,
  type WeeklySchoolReader,
} from './school-dismissal.js';

const revision = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const calendarId = (id: string) => `google:${id}`;

export function savedSchoolCareSources(deps: AgentDeps):
  | (OwnerCareSources & {
      readDismissals: WeeklySchoolReader;
      readMorningDismissals: BriefingSchoolPickupReader;
    })
  | undefined {
  const { config, persistence } = deps;
  if (!config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED || !persistence) return undefined;
  const connections = persistence.googleCalendarConnection;
  const contacts = persistence.listHouseholdCalendarContacts;
  const personal = personalCalendarAccountResolver(config, persistence);
  if (!connections?.getHousehold || !contacts || !personal) return undefined;
  const attribution = connections.getHousehold.bind(connections);
  const repository = deps.firestoreStore
    ? createFirestoreSchoolRhythmRepository(deps.firestoreStore)
    : persistence.driver === 'postgres'
      ? createPostgresSchoolRhythmRepository(deps.db)
      : null;
  if (!repository) return undefined;
  const carePlans = deps.firestoreStore
    ? createFirestoreWeeklyCarePlanRepository(deps.firestoreStore)
    : createPostgresWeeklyCarePlanRepository(deps.db);

  const schoolContext = async (ownerId: string) => {
    const [household, people] = await Promise.all([attribution(ownerId), contacts(ownerId)]);
    if (household?.ownerId !== ownerId) return null;
    const childRoles = (household.household?.roles ?? []).filter(({ role }) => role === 'child');
    const ownerContacts = new Map(
      people.filter(canConfirmHouseholdRole).map((person) => [person.id, person]),
    );
    // Revalidate the exact selected school in the ordinary personal Calendar
    // roster. Generic school events are not classified as closures.
    const readSources = async () => {
      if (!childRoles.length) return null;
      const account = await personal(ownerId);
      if (!account) return null;
      const roster = await fetchHouseholdCalendarRoster(account.client);
      await account.assertCalendarSettingsCurrent?.();
      if (!roster.complete) return null;
      const chosenSchools = new Set(
        account.household?.settings.choices
          .filter(({ purpose }) => purpose === 'school')
          .map(({ id }) => id),
      );
      const calendars = roster.calendars.filter(
        (entry) =>
          chosenSchools.has(entry.id) && canShowHouseholdCalendarDetails(entry, account.email),
      );
      return { account, calendars };
    };
    let sources: ReturnType<typeof readSources> | undefined;
    const source = () => (sources ??= readSources().catch(() => null));
    const service = createSchoolRhythmService({
      repository,
      connections,
      contacts,
      schoolSources: async () => (await source())?.calendars ?? [],
    });
    return { childRoles, ownerContacts, service, source };
  };

  const dismissalEvidence = async (
    request: Parameters<WeeklySchoolReader>[0] | { ownerId: string; now: Date; scheduledAt: Date },
  ) => {
    const context = await schoolContext(request.ownerId);
    if (!context) return [];
    const { childRoles, ownerContacts, service, source } = context;
    const findings = await Promise.all(
      childRoles.map(async ({ contactId }) => {
        const person = ownerContacts.get(contactId);
        const record = person && (await repository.read(request.ownerId, contactId));
        if (!person || !record?.settings) return null;
        const first =
          'scheduledAt' in request
            ? briefingSchoolDate(record.settings.timeZone, request.scheduledAt, request.now)
            : schoolWeekDates(request.weekStart, record.settings)[0];
        if (!first) return null;
        const { care, source: evidence } = await service.readDay(
          request.ownerId,
          contactId,
          first,
          async (permission, assertCurrent) => {
            if (permission.calendarId !== record.permission?.calendarId) return null;
            const current = await source();
            if (!current?.calendars.some(({ id }) => id === permission.calendarId)) return null;
            const assertSource = async () => {
              await assertCurrent();
              await current.account.assertCalendarSettingsCurrent?.();
            };
            return 'scheduledAt' in request
              ? readSchoolDismissalDay(
                  current.account.client,
                  record,
                  person.name,
                  request.ownerId,
                  first,
                  request.now,
                  assertSource,
                )
              : readSchoolDismissalWeek(
                  current.account.client,
                  record,
                  person.name,
                  request,
                  assertSource,
                );
          },
        );
        if (!evidence || care.revision !== record.revision) return null;
        const childRevision = 'identityRevision' in person && person.identityRevision;
        return isContactIdentityRevision(childRevision) ? { ...evidence, childRevision } : null;
      }),
    );
    return findings.filter((finding) => finding !== null);
  };

  return {
    async readGrants({ ownerId }) {
      const base = await connections.get(ownerId);
      if (base?.ownerId !== ownerId || base.connection?.status !== 'connected') return null;
      const schools = base.household?.choices.filter(({ purpose }) => purpose === 'school') ?? [];
      const sources: CareCoverageGrants['sources'] = Object.fromEntries(
        schools.map(({ id }) => [calendarId(id), 'school']),
      );
      return {
        revision: revision([base.connection.id, base.household?.revision, sources]),
        sources,
      };
    },
    readDismissals: dismissalEvidence,
    async readMorningDismissals({ ownerId, scheduledAt, now }) {
      const evidence = await dismissalEvidence({ ownerId, now, scheduledAt });
      return evidence.flatMap(
        ({
          occurrences,
          calendarId,
          weekStart: _date,
          pickup: _pickup,
          childRevision,
          ...binding
        }) =>
          occurrences.map(({ eventId, revision, ...day }) => ({
            ...binding,
            childRevision,
            ...day,
            source: { calendarId, eventId, revision },
          })),
      );
    },
    async readPlan({ ownerId, weekStart, timeZone, now }) {
      const context = await schoolContext(ownerId);
      if (!context) return null;
      const { childRoles, ownerContacts, service } = context;
      const days = careWeekDays(weekStart, timeZone);
      const first = days?.[0];
      if (!days || !first) return null;
      const children = await Promise.all(
        childRoles.map(async ({ contactId }) => {
          const person = ownerContacts.get(contactId);
          if (!person) return null;
          const record = await repository.read(ownerId, contactId);
          const child: CareWeekPlan['children'][number] = {
            id: contactId,
            label: person.name,
            days: {},
          };
          if (!record?.settings || !record.permission)
            return { child, binding: [record?.revision ?? null, false] };
          const { care } = await service.readDay(ownerId, contactId, first.date);
          if (
            (care.state !== 'configured' && care.state !== 'no-care') ||
            care.revision !== record.revision ||
            care.schoolId !== record.schoolId
          )
            return { child, binding: [care.revision, false] };
          // C6 verifies the same record and exact source for this local week.
          const settings = record.settings;
          const careDays: Record<string, { start: string; end: string }> = {};
          const schoolOverrides: Record<string, NonNullable<typeof child.schoolOverrides>[string]> =
            {};
          const nonSchoolDays = [];
          const adjustments = new Map(settings.adjustments.map((entry) => [entry.date, entry]));
          for (const { date } of days) {
            const weekday = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
            if (!settings.weekdays.includes(weekday)) {
              nonSchoolDays.push(date);
              continue;
            }
            const adjustment = adjustments.get(date);
            if (adjustment?.kind === 'closed') schoolOverrides[date] = { kind: 'closed' };
            if (adjustment?.kind === 'early-dismissal') {
              const pickup = careLocalInstant(date, adjustment.dismissal, settings.timeZone);
              if (pickup) schoolOverrides[date] = { kind: 'early-dismissal', pickupAt: pickup };
            }
            const start = careLocalInstant(date, settings.careStart, settings.timeZone);
            const end = careLocalInstant(date, settings.careEnd, settings.timeZone);
            if (start && end) careDays[date] = { start, end };
          }
          const weekly = await carePlans.read(ownerId, contactId, weekStart);
          const ownerCarePlan =
            weekly?.days &&
            weekly.schoolRevision === care.revision &&
            Date.parse(weekly.expiresAt) > +now
              ? weekly
              : undefined;
          return {
            child: {
              ...child,
              ownerCarePlan,
              schoolRevision: care.revision,
              school: calendarId(settings.calendarId),
              timeZone: settings.timeZone,
              days: careDays,
              schoolOverrides,
              nonSchoolDays,
            },
            binding: [care.revision, care.schoolId, care.permission, true],
          };
        }),
      );
      const activeChildren = children.filter((entry) => entry !== null);
      return {
        revision: revision(activeChildren),
        children: activeChildren.map(({ child }) => child),
        expiresAt: new Date(now.getTime() + 60_000),
      };
    },
    // A household role or an empty calendar is never explicit care.
    async readAvailability() {
      return null;
    },
  };
}
