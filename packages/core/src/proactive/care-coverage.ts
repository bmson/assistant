import type {
  ConfirmedCareFence,
  SchoolCareAuthority,
  SchoolCareOnCallFence,
  WeeklyCarePlanFence,
  WeeklyCarePlanRecord,
} from '@assistant/persistence';
import {
  calendarCivilBoundary,
  calendarCivilTime,
  calendarSourceInstant,
  calendarSourceInterval,
} from '../workflow/calendar-read-window.js';

export function isWeeklyCareRequest(text: string): boolean {
  return /^(?:show (?:me )?(?:the )?)?school and care(?: coverage)? (?:for )?(?:this|next) week[?.]?$/i.test(
    text.trim(),
  );
}

export type CareInterval = { start: string; end: string };
/** Resolve a saved school clock in the school's timezone. */
export function careLocalInstant(
  date: string,
  clock: string,
  timeZone: string,
): string | undefined {
  const instant = calendarCivilTime(date, clock, timeZone);
  return instant === undefined ? undefined : new Date(instant).toISOString();
}

export type CareSourceKind = 'school' | 'camp' | 'holiday' | 'caregiver' | 'work' | 'on-call';
type CalendarKind = Extract<CareSourceKind, 'school' | 'camp' | 'holiday'>;
type AvailabilityKind = Exclude<CareSourceKind, CalendarKind>;

export interface CareWeekRequest {
  ownerId: string;
  weekStart: string;
  timeZone: string;
  now: Date;
  /** Restrict morning observations to a single school-local day. */
  schoolDayAt?: Date;
}

/** C6 supplies owner-confirmed mappings, including an exhaustive eligible caregiver roster. */
export interface CareWeekPlan {
  revision: string;
  holiday?: string;
  children: ReadonlyArray<{
    id: string;
    label?: string;
    ownerCarePlan?: WeeklyCarePlanRecord;
    schoolRevision?: SchoolCareAuthority['schoolRevision'];
    timeZone?: string;
    nonSchoolDays?: readonly string[];
    schoolOverrides?: Readonly<
      Record<
        string,
        | { kind: 'closed' }
        | {
            kind: 'early-dismissal';
            pickupAt: string;
          }
      >
    >;
    // Dedicated feeds for this child’s closures and confirmed camp enrollment.
    school?: string;
    camp?: string;
    days: Readonly<Record<string, CareInterval | 'exempt'>>;
    caregivers?: ReadonlyArray<{ availability: string; work?: string; onCall?: string }>;
  }>;
  expiresAt: Date;
}

export interface CareCoverageGrants {
  /** Changes whenever any grant for this consumer or owner is replaced or withdrawn. */
  revision: string;
  sources: Readonly<Record<string, CareSourceKind>>;
  caregiver?: ConfirmedCareFence;
}

interface CalendarEvidence {
  interval: CareInterval & { calendarTimeZone?: string };
  status?: 'confirmed' | 'tentative' | 'cancelled';
  holiday?: string;
}

export type CareAvailabilityEvidence = {
  window: CareInterval;
  observedAt: Date;
  expiresAt: Date;
  complete: boolean;
} & (
  | { kind: 'caregiver' | 'work'; intervals: readonly CareInterval[] }
  | {
      kind: 'on-call';
      intervals: ReadonlyArray<
        CareInterval & { duty: 'primary' | 'secondary'; blocksCare: boolean }
      >;
    }
);

export interface CareCoverageReaders {
  readPlan(request: CareWeekRequest): Promise<CareWeekPlan | null>;
  readGrants(request: CareWeekRequest): Promise<CareCoverageGrants | null>;
  /** Caregiver intervals are exhaustive confirmed care, work contains busy intervals only. */
  readAvailability(
    request: CareWeekRequest,
    source: string,
    kind: AvailabilityKind,
    window: CareInterval,
  ): Promise<CareAvailabilityEvidence | null>;
  readPlannedCaregiver?(
    request: CareWeekRequest,
    authority: ConfirmedCareFence,
    window: CareInterval,
  ): Promise<CareAvailabilityEvidence | null>;
  readCalendar(
    request: CareWeekRequest,
    sources: ReadonlyMap<string, CalendarKind>,
  ): Promise<{
    events(source: string, day: CareInterval): readonly CalendarEvidence[] | null;
    stillCurrent(): Promise<boolean>;
  }>;
}

type Interval = { start: number; end: number };
export interface CareCoverageDay {
  childId: string;
  date: string;
  childLabel?: string;
  timeZone: string;
  school: 'closed' | 'early-dismissal' | 'no-closure' | 'unverified';
  pickupAt?: string;
  requiredCare?: CareInterval;
  holidays: string[] | null;
  camp: 'scheduled' | 'none' | 'unverified';
  coverage: 'covered' | 'uncovered' | 'exempt' | 'not-needed' | 'unverified';
  gaps: CareInterval[];
  /** Owner-confirmed unavailability or separately authorized participant care. */
  extendedCare?: {
    ownerOutOfOffice?: CareInterval;
    caregiver?: readonly CareInterval[];
    caregiverUnverified?: true;
    onCallUsed?: true;
    primaryDutyNeedsConfirmation?: true;
  };
  /** Positive owner evidence for the scheduled review. Other care never inherits this policy. */
  confirmedOwnerCare?: {
    interval: CareInterval;
    camp?: CareInterval;
    primaryDutyBlocksCare: boolean;
  };
}

/** The saved plan supplies the scope. Render only the coverage result, not a source identity. */
export function extendedCareFinding(day: CareCoverageDay, at: Date) {
  if (
    !day.extendedCare ||
    (!day.extendedCare.ownerOutOfOffice && !day.extendedCare.caregiver) ||
    !day.requiredCare ||
    Date.parse(day.requiredCare.end) <= +at
  )
    return null;
  const label = day.childLabel?.replace(/\s+/g, ' ').trim().slice(0, 80);
  const title = (text: string) => (label ? `${label} · ${text}` : text);
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: day.timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const ranges = (values: readonly CareInterval[]) =>
    values
      .map(
        ({ start, end }) => `${format.format(new Date(start))} – ${format.format(new Date(end))}`,
      )
      .join('; ');
  if (day.coverage === 'covered')
    return {
      title: title('Care coverage confirmed'),
      detail: ranges([day.requiredCare]),
      endsAt: day.requiredCare.end,
    };
  const gaps =
    day.coverage === 'uncovered' ? day.gaps.filter(({ end }) => Date.parse(end) > +at) : [];
  if (day.extendedCare.primaryDutyNeedsConfirmation)
    return {
      title: title('Care coverage needs confirmation'),
      detail: 'Confirm whether you can provide care during primary on-call duty.',
      endsAt: day.requiredCare.end,
    };
  const lastGap = gaps.at(-1);
  return lastGap
    ? {
        title: title('Care coverage needed'),
        detail: ranges(gaps),
        endsAt: lastGap.end,
      }
    : null;
}

const serialize = ({ start, end }: Interval): CareInterval => ({
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
});

function subtract(window: Interval, cover: readonly Interval[]): Interval[] {
  const gaps: Interval[] = [];
  let next = window.start;
  for (const { start, end } of [...cover].sort((a, b) => a.start - b.start)) {
    if (end <= next || start >= window.end) continue;
    if (start > next) gaps.push({ start: next, end: start });
    next = Math.max(next, end);
  }
  if (next < window.end) gaps.push({ start: next, end: window.end });
  return gaps;
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
export type CareCoverageWeek =
  | { status: 'assessed'; days: CareCoverageDay[] }
  | {
      status: 'unverified';
    };

const exactInterval = ({ start, end }: CareInterval) => calendarSourceInterval({ start, end });

/** Duty can affect only the part of the required window covered by the owner's own plan. */
export function primaryDutyCareImpact(day: CareCoverageDay, shift: CareInterval): CareInterval[] {
  const owner = day.confirmedOwnerCare;
  if (!owner || !day.requiredCare) return [];
  const required = exactInterval(day.requiredCare);
  const care = exactInterval(owner.interval);
  const duty = exactInterval(shift);
  if (!required || !care || !duty) return [];
  const window = {
    start: Math.max(required.start, care.start, duty.start),
    end: Math.min(required.end, care.end, duty.end),
  };
  if (window.start >= window.end) return [];
  const independentCover = [owner.camp, ...(day.extendedCare?.caregiver ?? [])];
  // Outside the owner’s confirmed care, loss of coverage is already accounted for.
  return subtract(
    window,
    [...independentCover, day.extendedCare?.ownerOutOfOffice].flatMap((source) => {
      const interval = source && exactInterval(source);
      return interval ? [interval] : [];
    }),
  ).map(serialize);
}

export function scheduledCareDutyWindow(day: CareCoverageDay, now: Date) {
  const required = day.requiredCare;
  return day.extendedCare &&
    required &&
    Date.parse(required.end) > +now &&
    primaryDutyCareImpact(day, required).length
    ? required
    : null;
}

/** Reconcile duty with the same coverage that already accounts for time away and independent care. */
export function assessScheduledCareWithDuty(
  day: CareCoverageDay,
  now: Date,
  rota: {
    window: { timeMin: string; timeMax: string };
    shifts: readonly (CareInterval & { duty: 'primary' | 'secondary' })[];
  } | null,
): CareCoverageDay {
  const required = scheduledCareDutyWindow(day, now);
  if (!required || !day.extendedCare) return day;
  const blocks = day.confirmedOwnerCare?.primaryDutyBlocksCare;
  if (
    !rota ||
    Date.parse(rota.window.timeMin) > Date.parse(required.start) ||
    Date.parse(rota.window.timeMax) < Date.parse(required.end)
  ) {
    return blocks ? { ...day, coverage: 'unverified', gaps: [] } : day;
  }
  const extendedCare = { ...day.extendedCare, onCallUsed: true as const };
  const impacts = rota.shifts
    .filter(({ duty }) => duty === 'primary')
    .flatMap((shift) => primaryDutyCareImpact(day, shift));
  if (!impacts.length) return { ...day, extendedCare };
  if (!blocks)
    return {
      ...day,
      extendedCare: { ...extendedCare, primaryDutyNeedsConfirmation: true },
      coverage: 'unverified',
      gaps: [],
    };
  if (day.extendedCare.caregiverUnverified)
    return { ...day, extendedCare, coverage: 'unverified', gaps: [] };
  const window = exactInterval(required);
  if (!window) return { ...day, extendedCare, coverage: 'unverified', gaps: [] };
  const uncovered = [...day.gaps, ...impacts].flatMap((slot) => {
    const interval = exactInterval(slot);
    return interval ? [interval] : [];
  });
  const remainingCoverage = subtract(window, uncovered);
  return {
    ...day,
    extendedCare,
    coverage: 'uncovered',
    gaps: subtract(window, remainingCoverage).map(serialize),
  };
}

function calendarIntervals(
  events: readonly CalendarEvidence[] | null,
  day: Interval,
): Array<Interval & { holiday?: string }> | null {
  if (!events) return null;
  const intervals = [];
  for (const event of events) {
    if (event.status === 'cancelled') continue;
    const interval = calendarSourceInterval(event.interval);
    if (!interval) return null;
    if (!overlaps(interval, day)) continue;
    if (event.status !== 'confirmed') return null;
    intervals.push({ ...interval, holiday: event.holiday });
  }
  return intervals;
}

function availabilityIntervals(
  evidence: CareAvailabilityEvidence | null,
  kind: AvailabilityKind,
  now: Date,
  window: Interval,
): Interval[] | null {
  if (
    !evidence?.complete ||
    evidence.kind !== kind ||
    !(evidence.observedAt <= now && now < evidence.expiresAt)
  )
    return null;
  const scope = exactInterval(evidence.window);
  if (!scope || scope.start > window.start || scope.end < window.end) return null;
  const intervals = [];
  for (const row of evidence.intervals) {
    const interval = exactInterval(row);
    if (!interval) return null;
    if (kind === 'on-call') {
      if (!('duty' in row)) return null;
      if (row.duty !== 'primary' && row.duty !== 'secondary') return null;
      if (typeof row.blocksCare !== 'boolean') return null;
      if (row.duty !== 'primary' || !row.blocksCare) continue;
    }
    intervals.push(interval);
  }
  return intervals;
}

export function careWeekDays(weekStart: string, zone: string) {
  if (calendarCivilBoundary(weekStart, zone) === undefined) return null;
  const first = Date.parse(weekStart);
  if (new Date(first).getUTCDay() !== 1) return null;
  const dates = Array.from({ length: 8 }, (_, i) =>
    new Date(first + i * 86_400_000).toISOString().slice(0, 10),
  );
  const days: Array<{ date: string; interval: Interval }> = [];
  for (let i = 0; i < 7; i++) {
    const date = dates[i] as string;
    const start = calendarCivilBoundary(date, zone);
    const end = calendarCivilBoundary(dates[i + 1] as string, zone);
    if (start === undefined || end === undefined || end <= start) return null;
    days.push({ date, interval: { start, end } });
  }
  return days;
}

export interface CareCoverageWitness {
  revision: string;
  expiresAt: Date;
  isCurrent(now: Date): Promise<boolean>;
  carePlanFences?: WeeklyCarePlanFence[];
  schoolAuthorities?: SchoolCareAuthority[];
  caregiverFences?: Array<{ childId: string; source: ConfirmedCareFence }>;
  onCall?: SchoolCareOnCallFence;
}

export async function readWeeklyCareCoverage(
  request: CareWeekRequest,
  readers: CareCoverageReaders,
  onAssessment?: (witness: CareCoverageWitness) => void,
): Promise<CareCoverageWeek> {
  const unverified = { status: 'unverified' } as const;
  const days = careWeekDays(request.weekStart, request.timeZone);
  if (!days) return unverified;
  const [plan, grants] = await Promise.all([
    readers.readPlan(request).catch(() => null),
    readers.readGrants(request).catch(() => null),
  ]);
  if (
    !plan?.revision ||
    !plan.children.length ||
    !(request.now < plan.expiresAt) ||
    !grants?.revision
  )
    return unverified;

  const childDays = plan.children.map(
    (child) => careWeekDays(request.weekStart, child.timeZone ?? request.timeZone) ?? days,
  );
  const window = {
    start: Math.min(
      ...childDays.map((days) => days[0]?.interval.start ?? Number.POSITIVE_INFINITY),
    ),
    end: Math.max(
      ...childDays.map((days) => days.at(-1)?.interval.end ?? Number.NEGATIVE_INFINITY),
    ),
  };
  const allowed = (source: string, kind: CareSourceKind) =>
    Object.hasOwn(grants.sources, source) && grants.sources[source] === kind;
  const calendars = new Map<string, CalendarKind>();
  if (plan.holiday && allowed(plan.holiday, 'holiday')) calendars.set(plan.holiday, 'holiday');
  for (const child of plan.children) {
    if (child.school && allowed(child.school, 'school')) calendars.set(child.school, 'school');
    if (child.camp && allowed(child.camp, 'camp')) calendars.set(child.camp, 'camp');
  }

  const ownerPlans = new Map(
    plan.children.flatMap((child) => {
      const record = child.ownerCarePlan;
      return record?.days &&
        record.ownerId === request.ownerId &&
        record.childId === child.id &&
        record.weekStart === request.weekStart &&
        Date.parse(record.expiresAt) > +request.now &&
        child.school &&
        allowed(child.school, 'school')
        ? [[child.id, record] as const]
        : [];
    }),
  );
  let expiry = Math.min(
    +plan.expiresAt,
    ...Array.from(ownerPlans.values(), (record) => Date.parse(record.expiresAt)),
  );
  const availability = new Map<string, Promise<Interval[] | null>>();
  function readAvailability(source: string, kind: AvailabilityKind) {
    if (!allowed(source, kind)) return Promise.resolve(null);
    const pending =
      availability.get(source) ??
      readers
        .readAvailability(request, source, kind, serialize(window))
        .catch(() => null)
        .then((evidence) => {
          const result = availabilityIntervals(evidence, kind, request.now, window);
          if (result && evidence) expiry = Math.min(expiry, +evidence.expiresAt);
          return result;
        });
    availability.set(source, pending);
    return pending;
  }

  const caregiverCover = await Promise.all(
    plan.children.map(async (child) => {
      if (!child.caregivers || !child.school || !allowed(child.school, 'school')) return null;
      const cover = await Promise.all(
        child.caregivers.map(async (caregiver) => {
          const [present, busy, duty] = await Promise.all([
            readAvailability(caregiver.availability, 'caregiver'),
            caregiver.work ? readAvailability(caregiver.work, 'work') : [],
            caregiver.onCall ? readAvailability(caregiver.onCall, 'on-call') : [],
          ]);
          if (!present || !busy || !duty) return null;
          return present.flatMap((interval) => subtract(interval, [...busy, ...duty]));
        }),
      );
      return cover.every((person) => person !== null) ? cover.flat() : null;
    }),
  );
  const plannedCare = new Map<string, Interval[] | null>();
  const caregiverChildren = new Set<string>();
  const caregiverAuthority = grants.caregiver;
  if (caregiverAuthority && readers.readPlannedCaregiver) {
    const readConfirmedCare = readers.readPlannedCaregiver;
    await Promise.all(
      plan.children.flatMap((child) => {
        const zone = child.timeZone ?? request.timeZone;
        return (ownerPlans.get(child.id)?.days ?? []).map(async (day) => {
          if (
            day.kind !== 'confirmed' ||
            !day.caregiver ||
            caregiverAuthority.revision !== day.caregiver.consentRevision ||
            caregiverAuthority.sourceId !== day.caregiver.sourceId
          )
            return;
          const planWindow = child.days[day.date];
          const school = child.schoolOverrides?.[day.date];
          const start = careLocalInstant(day.date, day.caregiver.hours.start, zone);
          const end = careLocalInstant(day.date, day.caregiver.hours.end, zone);
          const slot = start && end ? exactInterval({ start, end }) : undefined;
          if (!slot || !planWindow || planWindow === 'exempt' || !school) return;
          const required = exactInterval(planWindow);
          if (!required) return;
          const pickup =
            school.kind === 'early-dismissal'
              ? calendarSourceInstant(school.pickupAt)
              : required.start;
          if (pickup === undefined) return;
          const window = {
            start: Math.max(slot.start, required.start, pickup),
            end: Math.min(slot.end, required.end),
          };
          if (window.start >= window.end || window.end <= +request.now) return;
          const evidence = await readConfirmedCare(
            request,
            caregiverAuthority,
            serialize(window),
          ).catch(() => null);
          const confirmed = availabilityIntervals(
            evidence ?? null,
            'caregiver',
            request.now,
            window,
          );
          if (confirmed && evidence) {
            expiry = Math.min(expiry, +evidence.expiresAt);
            caregiverChildren.add(child.id);
          }
          plannedCare.set(JSON.stringify([child.id, day.date]), confirmed);
        });
      }),
    );
  }
  const calendar = await readers.readCalendar(request, calendars).catch(() => null);
  // Changes to the mapping, permissions or snapshot invalidate the assessment.
  const isCurrent = async (now: Date) => {
    if (+now >= expiry) return false;
    const [latestPlan, latestGrants] = await Promise.all([
      readers.readPlan({ ...request, now }).catch(() => null),
      readers.readGrants({ ...request, now }).catch(() => null),
    ]);
    return (
      latestPlan?.revision === plan.revision &&
      latestGrants?.revision === grants.revision &&
      (!caregiverChildren.size ||
        latestGrants?.caregiver?.revision === caregiverAuthority?.revision) &&
      (!calendar || (await calendar.stillCurrent().catch(() => false)))
    );
  };
  if (!(await isCurrent(request.now))) return unverified;
  onAssessment?.({
    revision: JSON.stringify([
      plan.revision,
      grants.revision,
      ...(caregiverChildren.size ? [caregiverAuthority?.revision] : []),
    ]),
    expiresAt: new Date(expiry),
    isCurrent,
    carePlanFences: Array.from(ownerPlans.values(), ({ days: _days, ...fence }) => fence),
    ...(caregiverAuthority && {
      caregiverFences: Array.from(caregiverChildren, (childId) => ({
        childId,
        source: caregiverAuthority,
      })),
    }),
    schoolAuthorities: plan.children.flatMap((child) =>
      child.schoolRevision && child.school && allowed(child.school, 'school')
        ? [{ ownerId: request.ownerId, childId: child.id, schoolRevision: child.schoolRevision }]
        : [],
    ),
  });
  const events = (source: string | undefined, day: CareInterval) =>
    source && calendars.has(source) ? (calendar?.events(source, day) ?? null) : null;

  return {
    status: 'assessed',
    days: plan.children.flatMap((child, index) =>
      (childDays[index] ?? days).map(({ date, interval }) => {
        const slice = serialize(interval);
        const school = calendarIntervals(events(child.school, slice), interval);
        const camp = calendarIntervals(events(child.camp, slice), interval);
        const holidays = calendarIntervals(events(plan.holiday, slice), interval);
        const care = child.days[date];
        const planned = care && care !== 'exempt' ? exactInterval(care) : undefined;
        const override =
          child.school && allowed(child.school, 'school')
            ? child.schoolOverrides?.[date]
            : undefined;
        const fullClosure =
          override?.kind === 'closed' ||
          school?.some(({ start, end }) => start <= interval.start && end >= interval.end);
        const pickup =
          override?.kind === 'early-dismissal'
            ? calendarSourceInstant(override.pickupAt)
            : undefined;
        const early = pickup !== undefined && pickup > interval.start && pickup < interval.end;
        const earlyPickup = !fullClosure && early ? pickup : undefined;
        const schoolState = fullClosure
          ? 'closed'
          : early
            ? 'early-dismissal'
            : !override &&
                (school?.length === 0 ||
                  (child.school &&
                    allowed(child.school, 'school') &&
                    child.nonSchoolDays?.includes(date)))
              ? 'no-closure'
              : 'unverified';
        const required =
          planned && planned.start >= interval.start && planned.end <= interval.end
            ? {
                start: !fullClosure && early ? Math.max(planned.start, pickup) : planned.start,
                end: planned.end,
              }
            : undefined;
        const needsCare = required && required.start < required.end;
        const campDuringCare = needsCare
          ? camp?.filter((slot) => overlaps(slot, required))
          : undefined;
        const result: CareCoverageDay = {
          childId: child.id,
          childLabel: child.label,
          date,
          timeZone: child.timeZone ?? request.timeZone,
          school: schoolState,
          ...(earlyPickup !== undefined ? { pickupAt: new Date(earlyPickup).toISOString() } : {}),
          ...((fullClosure || early) && needsCare ? { requiredCare: serialize(required) } : {}),
          holidays: holidays
            ? [...new Set(holidays.flatMap(({ holiday }) => (holiday ? [holiday] : [])))]
            : null,
          camp: campDuringCare ? (campDuringCare.length ? 'scheduled' : 'none') : 'unverified',
          coverage: 'unverified',
          gaps: [],
        };
        if (schoolState === 'no-closure' || (earlyPickup !== undefined && required && !needsCare))
          return { ...result, coverage: 'not-needed' };
        if (schoolState === 'unverified') return result;
        if (care === 'exempt') return { ...result, coverage: 'exempt' };
        const ownerPlan = ownerPlans.get(child.id);
        if (ownerPlan) {
          const confirmed = ownerPlan.days?.find((entry) => entry.date === date);
          if (confirmed?.kind === 'exempt')
            return { ...result, requiredCare: undefined, coverage: 'exempt' };
          if (confirmed?.kind !== 'confirmed' || !required || !needsCare) return result;
          const zone = child.timeZone ?? request.timeZone;
          const convert = (slot: NonNullable<typeof confirmed.camp>) => {
            const start = careLocalInstant(date, slot.start, zone);
            const end = careLocalInstant(date, slot.end, zone);
            return start && end ? exactInterval({ start, end }) : undefined;
          };
          const camp = confirmed.camp && convert(confirmed.camp);
          const ownerCare = confirmed.ownerCare && convert(confirmed.ownerCare);
          const ownerOutOfOffice =
            confirmed.ownerOutOfOffice && convert(confirmed.ownerOutOfOffice);
          if (
            (confirmed.camp && !camp) ||
            (confirmed.ownerCare && !ownerCare) ||
            (confirmed.ownerOutOfOffice && !ownerOutOfOffice)
          )
            return result;
          const ownerAvailable = ownerCare
            ? subtract(ownerCare, ownerOutOfOffice ? [ownerOutOfOffice] : [])
            : [];
          const caregiver = plannedCare.get(JSON.stringify([child.id, date])) ?? null;
          const caregiverUnverified = Boolean(confirmed.caregiver && !caregiver);
          const independentCoverage = [...ownerAvailable, ...(camp ? [camp] : [])];
          const gaps = subtract(required, [...independentCoverage, ...(caregiver ?? [])]);
          const unknown = gaps.length > 0 && caregiverUnverified;
          return {
            ...result,
            camp: camp && overlaps(camp, required) ? 'scheduled' : 'none',
            ...((ownerOutOfOffice || confirmed.caregiver) && {
              extendedCare: {
                ...(ownerOutOfOffice && { ownerOutOfOffice: serialize(ownerOutOfOffice) }),
                ...(caregiver && { caregiver: caregiver.map(serialize) }),
                ...(caregiverUnverified && { caregiverUnverified: true as const }),
              },
            }),
            ...(ownerCare && {
              confirmedOwnerCare: {
                interval: serialize(ownerCare),
                ...(camp && { camp: serialize(camp) }),
                primaryDutyBlocksCare: confirmed.primaryDutyBlocksCare === true,
              },
            }),
            coverage: unknown ? 'unverified' : gaps.length ? 'uncovered' : 'covered',
            gaps: unknown ? [] : gaps.map(serialize),
          };
        }
        const confirmedCaregivers = caregiverCover[index];
        if (!required || !needsCare || !campDuringCare) return result;
        const gaps = subtract(required, [...campDuringCare, ...(confirmedCaregivers ?? [])]);
        // Confirmed camp can prove full coverage even when caregiver evidence is absent.
        if (gaps.length && !confirmedCaregivers) return result;
        return {
          ...result,
          coverage: gaps.length ? 'uncovered' : 'covered',
          gaps: gaps.map(serialize),
        };
      }),
    ),
  };
}
