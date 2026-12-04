import { randomUUID } from 'node:crypto';
import {
  type CalendarRosterContact,
  canConfirmHouseholdRole,
  type GoogleCalendarConnectionRepository,
  type SchoolCareDay,
  type SchoolRhythmInput,
  type SchoolRhythmRepository,
  type SchoolSourcePermission,
  schoolCalendarDate,
} from '@assistant/persistence';

type Source = { id: string; name: string };
type Authority = Omit<SchoolSourcePermission, 'calendarId'>;
export class SchoolRhythmChanged extends Error {}

export function createSchoolRhythmService(ports: {
  repository: SchoolRhythmRepository;
  connections: GoogleCalendarConnectionRepository;
  contacts(ownerId: string): Promise<CalendarRosterContact[]>;
  schoolSources(ownerId: string): Promise<Source[]>;
  schoolPlaces?(ownerId: string): Promise<Source[]>;
}) {
  async function authority(ownerId: string, childId: string) {
    const [base, attribution, contacts] = await Promise.all([
      ports.connections.get(ownerId),
      ports.connections.getHousehold?.(ownerId),
      ports.contacts(ownerId),
    ]);
    if (
      base?.ownerId !== ownerId ||
      base.connection?.status !== 'connected' ||
      !base.household ||
      attribution?.ownerId !== ownerId ||
      attribution.connection?.id !== base.connection.id ||
      !attribution.household?.roles?.some(
        ({ contactId, role }) => contactId === childId && role === 'child',
      ) ||
      !contacts.some((contact) => contact.id === childId && canConfirmHouseholdRole(contact))
    )
      return null;
    const grant: Authority = {
      provider: 'google',
      connectionId: base.connection.id,
      selectionRevision: base.household.revision,
      attributionRevision: attribution.household.revision,
    };
    return {
      grant,
      selected: new Set(
        base.household.choices.filter(({ purpose }) => purpose === 'school').map(({ id }) => id),
      ),
    };
  }
  function authorizes(
    access: Awaited<ReturnType<typeof authority>>,
    permission: SchoolSourcePermission,
  ) {
    return (
      access?.grant.connectionId === permission.connectionId &&
      access.grant.selectionRevision === permission.selectionRevision &&
      access.grant.attributionRevision === permission.attributionRevision &&
      access.selected.has(permission.calendarId)
    );
  }

  function authorityRevision(grant: Authority) {
    return [grant.connectionId, grant.selectionRevision, grant.attributionRevision].join(':');
  }

  async function setup(ownerId: string, childId: string) {
    const record = await ports.repository.read(ownerId, childId);
    const access = await authority(ownerId, childId);
    const [sources, places] = access
      ? await Promise.all([
          ports.schoolSources(ownerId).catch(() => []),
          ports.schoolPlaces?.(ownerId).catch(() => []) ?? [],
        ])
      : [[], []];
    const current = access && (await authority(ownerId, childId));
    const options = sources.filter(
      ({ id }) => access && authorizes(current, { ...access.grant, calendarId: id }),
    );
    return {
      revision: record?.revision ?? null,
      schoolId: record?.schoolId ?? null,
      authorityRevision: current ? authorityRevision(current.grant) : null,
      settings: record?.settings ?? null,
      eligible: !!current,
      active:
        !!record?.permission &&
        options.some(({ id }) => id === record.permission?.calendarId) &&
        authorizes(current, record.permission),
      sources: options,
      places,
    };
  }

  async function save(
    ownerId: string,
    childId: string,
    expected: string | null,
    expectedAuthority: string | null,
    settings: SchoolRhythmInput | null,
  ) {
    let permission: SchoolSourcePermission | null = null;
    const prior = await ports.repository.read(ownerId, childId);
    if ((prior?.revision ?? null) !== expected || (!settings && !prior?.settings))
      throw new SchoolRhythmChanged();
    if (settings) {
      const access = await authority(ownerId, childId);
      if (!access || authorityRevision(access.grant) !== expectedAuthority)
        throw new SchoolRhythmChanged();
      permission = { ...access.grant, calendarId: settings.calendarId };
      const [sources, places] = await Promise.all([
        ports.schoolSources(ownerId),
        settings.placeId ? ports.schoolPlaces?.(ownerId) : [],
      ]);
      if (
        !sources.some(({ id }) => id === settings.calendarId) ||
        (settings.placeId && !places?.some(({ id }) => id === settings.placeId)) ||
        !authorizes(await authority(ownerId, childId), permission)
      )
        throw new SchoolRhythmChanged();
    }
    const revision = randomUUID();
    const schoolId = settings ? (prior?.schoolId ?? randomUUID()) : null;
    if (
      !(await ports.repository.change(expected, {
        ownerId,
        childId,
        revision,
        schoolId,
        settings,
        permission,
      }))
    )
      throw new SchoolRhythmChanged();
    const saved = await setup(ownerId, childId);
    if (saved.revision !== revision) throw new SchoolRhythmChanged();
    return saved;
  }

  // A caller doing provider I/O supplies its own validated reader. Withhold its
  // result if the record, child role or Calendar selection changes meanwhile.
  async function readDay<T>(
    ownerId: string,
    childId: string,
    date: string,
    readSource?: (
      permission: SchoolSourcePermission,
      assertCurrent: () => Promise<void>,
    ) => Promise<T>,
  ): Promise<{ care: SchoolCareDay; source: T | null }> {
    const record = await ports.repository.read(ownerId, childId);
    const revision = record?.revision ?? null;
    const unverified = { care: { state: 'unverified' as const, revision }, source: null };
    if (!record?.settings || !record.permission || !record.schoolId)
      return { care: { state: 'missing', revision }, source: null };
    const { settings, permission } = record;
    if (!schoolCalendarDate.safeParse(date).success) return unverified;
    const checkPermission = async () => {
      const [eligible, current] = await Promise.all([
        authority(ownerId, childId),
        ports.repository.read(ownerId, childId),
      ]);
      if (current?.revision !== revision || !authorizes(eligible, permission))
        throw new SchoolRhythmChanged();
    };
    const assertCurrent = async () => {
      await checkPermission();
      const sources = await ports.schoolSources(ownerId);
      if (!sources.some(({ id }) => id === permission.calendarId)) throw new SchoolRhythmChanged();
      await checkPermission();
    };
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
    const scheduled = settings.weekdays.includes(weekday);
    let source: T | null = null;
    try {
      await assertCurrent();
      if (scheduled && readSource) {
        source = await readSource(permission, assertCurrent);
        await assertCurrent();
      }
    } catch {
      return unverified;
    }
    const dayScope = {
      schoolId: record.schoolId,
      revision: record.revision,
      permission,
      date,
      timeZone: settings.timeZone,
    };
    if (!scheduled) return { care: { ...dayScope, state: 'no-care', day: null }, source: null };
    const adjustment = settings.adjustments.find((entry) => entry.date === date);
    return {
      care: {
        ...dayScope,
        state: 'configured',
        day: {
          kind: adjustment?.kind ?? 'normal',
          careStart: settings.careStart,
          careEnd: settings.careEnd,
          dismissal:
            adjustment?.kind === 'closed' ? null : (adjustment?.dismissal ?? settings.dismissal),
        },
      },
      source,
    };
  }
  return { setup, save, readDay };
}
