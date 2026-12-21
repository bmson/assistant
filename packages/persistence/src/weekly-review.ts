import { createHash } from 'node:crypto';
import { ownerLocalDay } from './nudge-policy.js';
import { type PulseRenewalFence, renewalMomentKey } from './pulse.js';
import type { Records } from './records.js';

export const WEEKLY_REVIEW_SCHEDULE = {
  name: 'weekly-review',
  cron: '0 18 * * 0',
  enabled: true,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'weekly-review.compose' },
} as const;

export const WEEKLY_REVIEW_TEMPLATE_KEY = `assistant.schedule.${WEEKLY_REVIEW_SCHEDULE.name}`;

export const CARE_LEAD_SCHEDULE = {
  ...WEEKLY_REVIEW_SCHEDULE,
  name: 'school-care-lead',
  cron: '0 8 * * *',
} as const;

export const WEEKLY_RENEWAL_LEAD_SCHEDULE = {
  ...WEEKLY_REVIEW_SCHEDULE,
  name: 'weekly-renewal-lead',
  cron: '0 18 * * 1-6',
} as const;

/** Keep school-care receipts out of the Pulse pacing ledger. */
export function schoolCareDeliveryReceiptName(agentId: string, key: string) {
  return `school-care-delivery:${agentId}:${key}`;
}

export const schoolBreakCoverageKind = 'break-coverage';

/** The lead publisher uses a separate briefing card for each confirmed gap. */
export function schoolBreakCoverageKeys(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  return [
    ...new Set(
      parts.flatMap((part) => {
        const id = part?.data?.id;
        if (part?.type !== 'data-card' || part.data?.kind !== 'briefing' || typeof id !== 'string')
          return [];
        const key = /^break-coverage:([a-f0-9]{64})$/u.exec(id)?.[1];
        return key ? [key] : [];
      }),
    ),
  ];
}

export function isCareLeadSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, CARE_LEAD_SCHEDULE);
}

export function isWeeklyReviewSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, WEEKLY_REVIEW_SCHEDULE);
}

export function isWeeklyRenewalLeadSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, WEEKLY_RENEWAL_LEAD_SCHEDULE);
}

function matchesReviewSchedule(
  row: Records['schedules'],
  definition: { name: string; cron: string },
): boolean {
  const template = row.taskTemplate as { job?: string; conversationId?: string } | null;
  return (
    row.name === definition.name &&
    row.cron === definition.cron &&
    row.seedTemplateKey === `assistant.schedule.${definition.name}` &&
    !row.seedReviewRequired &&
    template?.job === WEEKLY_REVIEW_SCHEDULE.taskTemplate.job &&
    !template.conversationId
  );
}

/** This grant applies to one owner and the exact managed weekly schedule. */
export function weeklyRenewalGrantKey(agentId: string, scheduleId: string) {
  return `weekly-renewals:grant:${agentId}:${scheduleId}`;
}

export function weeklyRenewalGrantRevision(value: unknown): string | null {
  return typeof value === 'string' && /^weekly-renewals:v1:[a-f0-9-]{36}$/u.test(value)
    ? value
    : null;
}

export function weeklyRenewalReceiptName(agentId: string, key: string) {
  return `weekly-renewal-delivery:${agentId}:${key}`;
}

export function isWeeklyRenewalMomentKey(key: unknown): key is string {
  return typeof key === 'string' && /^renewal:weekly-t3:[a-f0-9]{64}$/.test(key);
}

export function weeklyRenewalMomentKey(
  agentId: string,
  source: Extract<PulseRenewalFence, { renewalDate: string }>,
) {
  return `renewal:weekly-t3:${renewalMomentKey(agentId, source).slice('renewal:'.length)}`;
}

export const weeklyRenewalRatingKind = 'weekly-renewal-reminder';
export const weeklyReviewItemLimit = 7;
export const calendarConflictDetailLimit = 4;

// One compact witness on the existing weekly decision. Separate Pulse moments
// for these rows would consume the daily interruption budget. Bind the section
// even when all the conflicts lost their slots to higher-priority findings.
export function weeklyConflictReceipt(
  taskId: string,
  produced: number,
  indices: readonly number[],
  items: readonly { title: string; detail: string }[],
) {
  const digest = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const rows = items.map(({ title, detail }) => [title, detail]);
  return {
    produced,
    section: digest([taskId, rows]),
    keys: indices.map(
      (index) => `weekly-calendar-conflict:${digest([taskId, index, rows[index]])}`,
    ),
  };
}
export const weeklyRenewalSectionLimit = 7;
export const weeklyBirthdayShippingSectionLimit = 6;
export const weeklyRenewalSectionTitle = 'Renewing in three days';
export const vehicleServiceKind = 'vehicle-service';
/** Upper bound on the optional survey of cycles beyond the seven saved items. */
export const weeklyVehicleCandidateLimit = 100;

export function isWeeklyVehicleServiceKey(key: unknown): key is string {
  return typeof key === 'string' && /^vehicle-service:[a-f0-9]{64}$/u.test(key);
}
const weeklyReviewPublicationPart = 'data-weekly-review-publication';

export type WeeklySchoolCapacityKind = 'school-day-change' | 'break-coverage';

export function weeklyReviewPublicationWitness(
  taskId: string,
  occurrenceId: string,
  renewalKeys: readonly string[],
  candidates: {
    renewalCandidates?: { messageId: string; produced: number; catchUpSlots?: number };
    birthdayShippingCandidates?: { messageId: string; produced: number };
    conflictCandidates?: { messageId: string; produced: number; indices: readonly number[] };
    onCallCandidates?: { messageId: string; produced: number; selected: number };
    schoolCandidates?: {
      messageId: string;
      kinds: readonly { kind: WeeklySchoolCapacityKind; produced: number; selected: number }[];
    };
    holidayShippingCandidates?: { messageId: string; produced: 1; momentKey: string };
    vehicleCandidates?: { messageId: string; produced: number; selected: number };
  },
) {
  const {
    renewalCandidates,
    birthdayShippingCandidates,
    onCallCandidates,
    conflictCandidates,
    schoolCandidates,
    holidayShippingCandidates,
    vehicleCandidates,
  } = candidates;
  return {
    type: weeklyReviewPublicationPart,
    data: {
      taskId,
      occurrenceId,
      renewalKeys,
      ...(renewalCandidates && { renewalCandidates }),
      ...(birthdayShippingCandidates && { birthdayShippingCandidates }),
      ...(onCallCandidates && { onCallCandidates }),
      ...(conflictCandidates && { conflictCandidates }),
      ...(schoolCandidates && { schoolCandidates }),
      ...(holidayShippingCandidates && { holidayShippingCandidates }),
      ...(vehicleCandidates && { vehicleCandidates }),
    },
  };
}

function savedVehicleCandidates(
  parts: unknown[],
  raw: { messageId?: unknown; produced?: unknown; selected?: unknown },
  capacity: number,
) {
  const { messageId, produced, selected } = raw;
  if (
    typeof messageId !== 'string' ||
    !messageId.trim() ||
    Object.keys(raw).length !== 3 ||
    typeof produced !== 'number' ||
    !Number.isSafeInteger(produced) ||
    produced <= 0 ||
    produced > weeklyVehicleCandidateLimit ||
    selected !== Math.min(produced, capacity)
  )
    return;
  const ids = new Set<string>();
  for (const part of parts) {
    const { type, data } = (part ?? {}) as {
      type?: unknown;
      data?: { id?: unknown; kind?: unknown; title?: unknown };
    };
    if (type !== 'data-card' || data?.kind === 'briefing') continue;
    if (
      data?.kind !== 'status' ||
      !isWeeklyVehicleServiceKey(data.id) ||
      typeof data.title !== 'string' ||
      !data.title.trim() ||
      ids.has(data.id)
    )
      return;
    ids.add(data.id);
  }
  if (ids.size !== selected) return;
  return { messageId, produced, capacityHeld: produced - selected };
}

// The Sunday review can recover on Monday before 09:00 owner-local. Only
// logistics take slots away from renewals then. Never infer a hold from an
// absent renewal section or a legacy review without this explicit witness.
function validCatchUpCapacity(
  sections: Array<{ title?: unknown; type?: unknown; items?: unknown } | null>,
  timeZone: string,
  publishedAt: Date | undefined,
  monday: Date,
  slots: number,
) {
  if (
    !(publishedAt instanceof Date) ||
    !Number.isFinite(+publishedAt) ||
    ownerLocalDay(timeZone, publishedAt) !== monday.toISOString().slice(0, 10)
  )
    return false;
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(publishedAt);
  const logistics = sections.filter((section) => section?.title === 'Week-ahead logistics');
  const [section] = logistics;
  return (
    Number(hour) < 9 &&
    logistics.length === 1 &&
    section?.type === 'attention' &&
    Array.isArray(section.items) &&
    section.items.length + slots === weeklyReviewItemLimit &&
    section.items.every((item) => typeof item?.title === 'string' && item.title.trim())
  );
}

/** The code-only publisher writes this evidence in the same transaction as the notice. */
export function savedWeeklyReviewEvidence(
  parts: unknown,
  task: Records['tasks'],
  publishedAt?: Date,
) {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; schedule?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  const payload = trigger?.payload;
  const lead = payload?.schedule === WEEKLY_RENEWAL_LEAD_SCHEDULE.name;
  const occurrenceId = task.externalEventId;
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    trigger?.source !== 'schedule' ||
    payload?.job !== WEEKLY_REVIEW_SCHEDULE.taskTemplate.job ||
    (!lead && payload.schedule !== WEEKLY_REVIEW_SCHEDULE.name) ||
    !occurrenceId ||
    trigger.externalEventId !== occurrenceId ||
    payload.occurrenceId !== occurrenceId ||
    typeof payload.scheduleId !== 'string' ||
    !payload.scheduleId ||
    !Array.isArray(parts)
  )
    return null;
  const prefix = `schedule:${payload.scheduleId}:`;
  const dueAt = new Date(occurrenceId.slice(prefix.length));
  if (
    !occurrenceId.startsWith(prefix) ||
    !Number.isFinite(+dueAt) ||
    occurrenceId !== prefix + dueAt.toISOString()
  )
    return null;

  const markers = parts.filter((part) => part?.type === weeklyReviewPublicationPart);
  const witness = markers[0]?.data;
  const keys: unknown = witness?.renewalKeys;
  const cards = parts.filter(
    (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
  );
  const card = cards[0]?.data;
  if (
    markers.length !== 1 ||
    witness?.taskId !== task.id ||
    witness.occurrenceId !== occurrenceId ||
    !Array.isArray(keys) ||
    keys.length > weeklyRenewalSectionLimit ||
    !keys.every(isWeeklyRenewalMomentKey) ||
    new Set(keys).size !== keys.length ||
    cards.length !== 1 ||
    card?.review !== 'weekly' ||
    typeof card.timeZone !== 'string' ||
    !Array.isArray(card.sections)
  )
    return null;
  let day: string;
  try {
    day = ownerLocalDay(card.timeZone, dueAt);
  } catch {
    return null;
  }
  const slot = new Date(`${day}T00:00:00Z`);
  if (lead ? slot.getUTCDay() === 0 : slot.getUTCDay() !== 0) return null;
  if (!lead) slot.setUTCDate(slot.getUTCDate() + 1);
  const publicationKey = `${lead ? 'weekly-renewal' : 'weekly-review-v1'}:${task.agentId}:${slot.toISOString().slice(0, 10)}`;
  if (card.id !== publicationKey || (lead && keys.length === 0)) return null;
  const sections = card.sections.filter(
    (section: { title?: string } | null) => section?.title === weeklyRenewalSectionTitle,
  );
  const [section] = sections;
  if (
    keys.length
      ? sections.length !== 1 ||
        section?.type !== 'upcoming' ||
        !Array.isArray(section.items) ||
        section.items.length !== keys.length
      : sections.length !== 0
  )
    return null;

  const candidate = witness?.renewalCandidates;
  const produced = candidate?.produced;
  const catchUp = candidate != null && Object.hasOwn(candidate, 'catchUpSlots');
  const slots = catchUp ? candidate.catchUpSlots : weeklyRenewalSectionLimit;
  const renewalCandidates =
    typeof candidate?.messageId === 'string' &&
    candidate.messageId &&
    typeof produced === 'number' &&
    Number.isSafeInteger(produced) &&
    produced > 0 &&
    Number.isSafeInteger(slots) &&
    slots >= 0 &&
    keys.length === Math.min(produced, slots) &&
    (!catchUp ||
      (!lead &&
        card.presentation == null &&
        validCatchUpCapacity(card.sections, card.timeZone, publishedAt, slot, slots)))
      ? {
          messageId: candidate.messageId as string,
          produced,
          capacityHeld: produced - keys.length,
          ...(catchUp ? { catchUp: true } : {}),
        }
      : undefined;
  const shipping = lead ? undefined : witness?.birthdayShippingCandidates;
  const shippingSections = shipping
    ? card.sections.filter(
        (section: { title?: string } | null) => section?.title === 'Birthday shipping',
      )
    : [];
  const shippingSection = shippingSections[0];
  const selectedShipping =
    shippingSections.length === 1 &&
    shippingSection?.type === 'upcoming' &&
    Array.isArray(shippingSection.items)
      ? shippingSection.items.length
      : 0;
  const birthdayShippingCandidates =
    typeof shipping?.messageId === 'string' &&
    shipping.messageId &&
    typeof shipping.produced === 'number' &&
    Number.isSafeInteger(shipping.produced) &&
    selectedShipping > 0 &&
    selectedShipping === Math.min(shipping.produced, weeklyBirthdayShippingSectionLimit)
      ? {
          messageId: shipping.messageId,
          produced: shipping.produced,
          capacityHeld: shipping.produced - selectedShipping,
        }
      : undefined;
  const holiday = lead ? undefined : witness?.holidayShippingCandidates;
  const holidayShippingCandidates =
    card.presentation == null &&
    typeof holiday?.messageId === 'string' &&
    holiday.messageId &&
    holiday.produced === 1 &&
    typeof holiday.momentKey === 'string' &&
    weeklyLogisticsKindForKey(holiday.momentKey) === 'weekly-holiday-shipping' &&
    Object.keys(holiday).length === 3 &&
    weeklyLogisticsRows(parts, task.id).some(({ momentKey }) => momentKey === holiday.momentKey)
      ? { messageId: holiday.messageId as string, momentKey: holiday.momentKey as string }
      : undefined;
  // The on-call rows share logistics space with school and Calendar findings.
  // A due renewal can reserve one slot, even when seven findings were eligible.
  const conflicts = lead ? undefined : witness?.conflictCandidates;
  const duty = lead ? undefined : witness?.onCallCandidates;
  const school = lead ? undefined : witness?.schoolCandidates;
  const vehicle = lead ? undefined : witness?.vehicleCandidates;
  const logistics =
    duty || school || vehicle || conflicts
      ? card.sections.filter(
          (section: { title?: unknown } | null) => section?.title === 'Week-ahead logistics',
        )
      : [];
  const sectionSize =
    logistics.length === 1 &&
    logistics[0]?.type === 'attention' &&
    Array.isArray(logistics[0]?.items)
      ? logistics[0].items.length
      : 0;
  // Vehicle cards take only the space left after logistics and renewals. The
  // separate birthday and holiday sections do not use that space.
  const vehicleCandidates =
    vehicle &&
    card.presentation == null &&
    logistics.length === 1 &&
    logistics[0]?.type === 'attention' &&
    Array.isArray(logistics[0]?.items) &&
    sectionSize <= weeklyReviewItemLimit &&
    logistics[0].items.every(
      (item: { title?: unknown } | null) => typeof item?.title === 'string' && item.title.trim(),
    )
      ? savedVehicleCandidates(
          parts,
          vehicle,
          Math.max(0, weeklyReviewItemLimit - sectionSize - keys.length),
        )
      : undefined;
  type SchoolCount = { kind: WeeklySchoolCapacityKind; produced: number; capacityHeld: number };
  const schoolCandidates: SchoolCount[] =
    typeof school?.messageId === 'string' &&
    school.messageId &&
    Array.isArray(school.kinds) &&
    school.kinds.length > 0 &&
    school.kinds.length <= 2 &&
    logistics.length === 1 &&
    sectionSize > 0 &&
    sectionSize <= weeklyReviewItemLimit
      ? school.kinds.flatMap(
          (
            row: { kind?: unknown; produced?: unknown; selected?: unknown } | null,
          ): SchoolCount[] => {
            const kind = row?.kind;
            if (
              (kind !== 'school-day-change' && kind !== 'break-coverage') ||
              school.kinds.filter(
                (candidate: { kind?: unknown } | null) => candidate?.kind === kind,
              ).length !== 1 ||
              typeof row?.produced !== 'number' ||
              !Number.isSafeInteger(row.produced) ||
              row.produced <= 0 ||
              typeof row.selected !== 'number' ||
              !Number.isSafeInteger(row.selected) ||
              row.selected < 0 ||
              row.selected > row.produced ||
              row.selected > sectionSize ||
              (row.selected < row.produced &&
                sectionSize !== weeklyReviewItemLimit &&
                !(keys.length > 0 && sectionSize === weeklyReviewItemLimit - 1))
            )
              return [];
            return [{ kind, produced: row.produced, capacityHeld: row.produced - row.selected }];
          },
        )
      : [];
  const indices: unknown = conflicts?.indices;
  const conflictCandidates =
    typeof conflicts?.messageId === 'string' &&
    conflicts.messageId &&
    Number.isSafeInteger(conflicts.produced) &&
    conflicts.produced > 0 &&
    conflicts.produced <= calendarConflictDetailLimit &&
    card.presentation == null &&
    sectionSize > 0 &&
    sectionSize <= weeklyReviewItemLimit &&
    logistics[0].items.every(
      (row: LogisticsRow | null) =>
        typeof row?.title === 'string' && row.title.trim() && typeof row.detail === 'string',
    ) &&
    Array.isArray(indices) &&
    indices.length <= sectionSize &&
    indices.length <= conflicts.produced &&
    indices.every(
      (index, i) =>
        Number.isInteger(index) &&
        index >= 0 &&
        index < sectionSize &&
        (i === 0 || index > indices[i - 1]),
    ) &&
    (indices.length === conflicts.produced ||
      sectionSize === weeklyReviewItemLimit ||
      (keys.length > 0 && sectionSize === weeklyReviewItemLimit - 1))
      ? {
          messageId: conflicts.messageId as string,
          indices: indices as number[],
          ...weeklyConflictReceipt(task.id, conflicts.produced, indices, logistics[0].items),
          capacityHeld: conflicts.produced - indices.length,
        }
      : undefined;
  const onCallCandidates =
    typeof duty?.messageId === 'string' &&
    duty.messageId &&
    Number.isSafeInteger(duty.produced) &&
    duty.produced > 0 &&
    Number.isSafeInteger(duty.selected) &&
    duty.selected >= 0 &&
    duty.selected <= duty.produced &&
    duty.selected <= sectionSize &&
    sectionSize <= weeklyReviewItemLimit &&
    (duty.selected === duty.produced ||
      sectionSize === weeklyReviewItemLimit ||
      (keys.length > 0 && sectionSize === weeklyReviewItemLimit - 1))
      ? {
          messageId: duty.messageId as string,
          produced: duty.produced as number,
          capacityHeld: duty.produced - duty.selected,
        }
      : undefined;
  return {
    kind: lead ? ('weekly-renewal-lead' as const) : ('weekly-review' as const),
    publicationKey,
    scheduleId: payload.scheduleId,
    renewalKeys: keys,
    ...(renewalCandidates && { renewalCandidates }),
    ...(birthdayShippingCandidates && { birthdayShippingCandidates }),
    ...(onCallCandidates && { onCallCandidates }),
    ...(conflictCandidates && { conflictCandidates }),
    ...(vehicleCandidates && { vehicleCandidates }),
    ...(holidayShippingCandidates && { holidayShippingCandidates }),
    ...(schoolCandidates.length > 0 && {
      schoolCandidates: { messageId: school.messageId as string, kinds: schoolCandidates },
    }),
  };
}

const weeklyLogisticsSections = {
  'weekly-birthday-shipping': {
    title: 'Birthday shipping',
    type: 'upcoming',
    limit: weeklyBirthdayShippingSectionLimit,
  },
  'weekly-holiday-shipping': { title: 'Holiday shipping', type: 'upcoming', limit: 1 },
  'weekly-on-call': {
    title: 'Week-ahead logistics',
    type: 'attention',
    limit: weeklyReviewItemLimit,
  },
} as const;

export type WeeklyLogisticsKind = keyof typeof weeklyLogisticsSections;

export function isWeeklyLogisticsKind(kind: string): kind is WeeklyLogisticsKind {
  return Object.hasOwn(weeklyLogisticsSections, kind);
}

export function weeklyLogisticsKindForKey(
  key: string,
): WeeklyLogisticsKind | 'weekly-calendar-conflict' | undefined {
  if (/^weekly-calendar-conflict:[a-f0-9]{64}$/u.test(key)) return 'weekly-calendar-conflict';
  const match = /^(weekly-(?:birthday-shipping|holiday-shipping|on-call)):[a-f0-9]{64}$/.exec(key);
  return match?.[1] && isWeeklyLogisticsKind(match[1]) ? match[1] : undefined;
}

/** Derive opaque keys from exact saved rows. Only the publisher can designate an on-call row. */
type ShippingEvent = { calendarId?: unknown; eventId?: unknown; start?: unknown };
type LogisticsRow = {
  title?: unknown;
  detail?: unknown;
  source?: {
    kind?: unknown;
    occasionId?: unknown;
    occurrence?: unknown;
    due?: unknown;
    key?: unknown;
    holiday?: ShippingEvent;
    cutoff?: ShippingEvent;
  };
};

export function weeklyLogisticsRows(parts: unknown, taskId: string) {
  if (!Array.isArray(parts)) return [];
  const envelopes = parts.filter(
    (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
  );
  const envelope = envelopes[0]?.data;
  if (envelopes.length !== 1 || envelope?.review !== 'weekly' || !Array.isArray(envelope.sections))
    return [];
  return (Object.keys(weeklyLogisticsSections) as WeeklyLogisticsKind[]).flatMap((kind) => {
    const metadata = weeklyLogisticsSections[kind];
    const matches = envelope.sections.filter(
      (section: { title?: string } | null) => section?.title === metadata.title,
    );
    const section = matches[0];
    if (
      matches.length !== 1 ||
      section?.type !== metadata.type ||
      !Array.isArray(section.items) ||
      section.items.length > metadata.limit
    )
      return [];
    return section.items.flatMap((row: LogisticsRow | null, index: number) => {
      if (typeof row?.title !== 'string' || !row.title.trim() || typeof row.detail !== 'string')
        return [];
      const source = row.source;
      const event = (value?: ShippingEvent) => [value?.calendarId, value?.eventId, value?.start];
      const sourceIdentity =
        kind === 'weekly-birthday-shipping'
          ? [source?.kind, source?.occasionId, source?.occurrence, source?.due, source?.key]
          : kind === 'weekly-holiday-shipping'
            ? [source?.kind, event(source?.holiday), event(source?.cutoff)]
            : [];
      const digest = createHash('sha256')
        .update(JSON.stringify([taskId, kind, index, row.title, row.detail, sourceIdentity]))
        .digest('hex');
      return [{ kind, index, momentKey: `${kind}:${digest}` }];
    });
  });
}
