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
import { canConfirmHouseholdRole, canShowHouseholdCalendarDetails } from '@assistant/persistence';
import {
  fetchHouseholdCalendarRoster,
  personalCalendarAccountResolver,
} from '@assistant/tools/modules/google';
import type { OwnerCareSources } from './care-coverage.js';
import type { AgentDeps } from './deps.js';

const revision = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const calendarId = (id: string) => `google:${id}`;

export function savedSchoolCareSources(deps: AgentDeps): OwnerCareSources | undefined {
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
    async readPlan({ ownerId, weekStart, timeZone, now }) {
      const [household, people] = await Promise.all([attribution(ownerId), contacts(ownerId)]);
      if (household?.ownerId !== ownerId) return null;
      const childRoles = (household.household?.roles ?? []).filter(({ role }) => role === 'child');
      const ownerContacts = new Map(
        people.filter(canConfirmHouseholdRole).map((person) => [person.id, person]),
      );
      const days = careWeekDays(weekStart, timeZone);
      const first = days?.[0];
      if (!days || !first) return null;

      // Revalidate the exact selected school in the ordinary personal Calendar
      // roster. Generic school events are not classified as closures.
      const readSources = async () => {
        if (!childRoles.length) return [];
        const account = await personal(ownerId);
        if (!account) return [];
        const roster = await fetchHouseholdCalendarRoster(account.client);
        await account.assertCalendarSettingsCurrent?.();
        if (!roster.complete) return [];
        const chosenSchools = new Set(
          account.household?.settings.choices
            .filter(({ purpose }) => purpose === 'school')
            .map(({ id }) => id),
        );
        return roster.calendars.filter(
          (entry) =>
            chosenSchools.has(entry.id) && canShowHouseholdCalendarDetails(entry, account.email),
        );
      };
      let sources: ReturnType<typeof readSources> | undefined;
      const service = createSchoolRhythmService({
        repository,
        connections,
        contacts,
        schoolSources: () => (sources ??= readSources().catch(() => [])),
      });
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
