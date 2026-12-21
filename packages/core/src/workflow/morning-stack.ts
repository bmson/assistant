import { createHash } from 'node:crypto';
import {
  type BirthdayGiftReference,
  type BirthdayReminder,
  type BriefingDelivery,
  type BriefingSchoolCarePublication,
  type BriefingSchoolPickupPublication,
  briefingSchoolCareIsCurrent,
  briefingSchoolPickupIsCurrent,
  type CalendarBirthdaySource,
  civilMidnight,
  commitmentCardBinding,
  type EveningWeatherEvidence,
  eligibleRankedPromise,
  type GiftThankYouReference,
  type GroundedBill,
  horizonUrgency,
  type InvitationReminder,
  inMomentHorizon,
  MAX_MORNING_STACK_CARDS,
  type MorningCalendarChange,
  type MorningCalendarFinding,
  type MorningStackActivityKind,
  morningBirthdayKey,
  morningCalendarBirthdayKey,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  morningPromiseRevision,
  ownerLocalDay,
  type RankedMorningCandidateCount,
  type Records,
  type SchoolDeadlineCandidate,
  schoolDeadlineMomentKey,
  scoreEligibleMoment,
  scoreMoment,
  supportsMorningPublicationHold,
  weightMomentScore,
} from '@assistant/persistence';
import { collapseWhitespace, ownerDateTime, truncateAtBoundary } from '../owner-text.js';
import type { EventSalience } from '../proactive/calendar-salience.js';
import { briefingCommitmentDue } from '../proactive/life-context.js';
import type { BriefingCalendarEvent } from './briefing.js';
import { canonicalOccurrenceGroups, verifiedPersonalCommitment } from './calendar-relationship.js';
import { hasVerifiedEventStart } from './outdoor-event-weather.js';
import type { WeatherImpactItem } from './weather-impact.js';

export { morningCalendarConflictKey } from './calendar-conflicts.js';

export const MORNING_STACK_TARGET = 3;
const text = (value: string) => truncateAtBoundary(collapseWhitespace(value), 180);

function moment(
  activityKind: MorningStackActivityKind,
  id: string,
  category:
    | 'calendar'
    | 'commitment'
    | 'email'
    | 'school'
    | 'weather'
    | 'occasion'
    | 'invitation'
    | 'event',
  due: number,
  title: string,
  why: string,
  nextStep: string,
  timeZone: string,
  score: number,
  calendarLeadKey?: string,
) {
  return {
    due,
    score,
    activityKind,
    calendarLeadKey,
    part: {
      type: 'data-card' as const,
      data: {
        kind: 'proactive-alert' as const,
        id,
        category,
        title,
        urgencyLabel: 'Today',
        summary: why,
        details: [{ label: 'Next step', value: nextStep }],
        timeZone,
      },
    },
  };
}

function withDeliveryDate(shipment: ReturnType<typeof moment>, deliveryDate: string) {
  shipment.part.data.details.push({ label: 'Delivery date', value: deliveryDate });
  return shipment;
}

type SchoolCareFinding = {
  item: { title: string; detail: string; date: string };
  source: BriefingSchoolCarePublication;
};

function schoolMomentId(kind: 'pickup' | 'care', identity: readonly string[]) {
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return `morning-school-${kind}:${digest}`;
}

export function morningSchoolPickupKey(row: BriefingSchoolPickupPublication) {
  if (row.source.kind === 'owner-adjustment')
    return schoolMomentId('pickup', [
      row.ownerId,
      row.childId,
      row.ownerDay,
      'owner-adjustment',
      row.schoolId,
      row.source.revision,
      row.pickupAt,
    ]);
  return schoolMomentId('pickup', [
    row.ownerId,
    row.childId,
    row.ownerDay,
    row.source.calendarId,
    row.source.eventId,
    row.source.revision,
    row.pickupAt,
  ]);
}

export function morningSchoolCareKey({ item, source }: SchoolCareFinding) {
  return schoolMomentId('care', [
    source.plan.ownerId,
    source.plan.childId,
    source.ownerDay,
    source.plan.revision,
    source.endsAt,
    item.title,
    item.detail,
  ]);
}

export function schoolPickupDisplay(row: BriefingSchoolPickupPublication) {
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: row.timeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(row.pickupAt));
  const ownerConfirmed = row.source.kind === 'owner-adjustment';
  return {
    title: `Early dismissal · pickup at ${time}`,
    detail: ownerConfirmed
      ? 'Owner-confirmed school schedule'
      : collapseWhitespace(row.childLabel).slice(0, 80),
    date: row.date,
    pickupAt: row.pickupAt,
    schoolOccurrence: ownerConfirmed ? { kind: row.source.kind } : row.source,
  };
}

export function morningCommitmentKey(row: Records['commitments']) {
  return `morning-commitment:${row.id}:${row.dueAt?.getTime()}`;
}

export interface RankedMorningWeather {
  item: WeatherImpactItem;
  evidence: EveningWeatherEvidence;
  source: BriefingCalendarEvent;
}

function weatherCalendarFacts(event: BriefingCalendarEvent) {
  return JSON.stringify([
    event.calendarId,
    event.eventId,
    Date.parse(event.start),
    Date.parse(event.end),
    event.status,
    collapseWhitespace(event.summary),
    collapseWhitespace(event.location ?? ''),
    collapseWhitespace(event.description ?? ''),
  ]);
}

export function morningWeatherCardId(day: string, occurrence: string) {
  return `weather-impact:morning:${day}:${occurrence}`;
}

export function birthdayReminderDisplay(source: BirthdayReminder) {
  const name = truncateAtBoundary(collapseWhitespace(source.contactName), 120);
  if (source.stage === 'prepare')
    return {
      title: `${name}’s birthday is tomorrow`,
      detail: 'Get a birthday card ready if you’d like.',
    };
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'long',
    day: 'numeric',
  }).format(new Date(`${source.shipBy ?? source.due}T12:00:00Z`));
  if (source.stage === 'ship-ahead')
    return {
      title: `Ship by ${date} · ${name}’s birthday`,
      detail: 'Your saved shipping deadline is in three days.',
    };
  if (source.stage === 'order')
    return {
      title: `Order a gift for ${name}’s birthday`,
      detail: 'If you’d like to send a gift, check the delivery date before ordering.',
    };
  return source.stage === 'ship'
    ? {
        title: `Ship by ${date} · ${name}’s birthday`,
        detail: 'If you’re sending a gift, aim to ship today based on your saved shipping lead.',
      }
    : { title: `${name}’s birthday`, detail: 'Wish them a happy birthday today.' };
}

export interface CalendarBirthdayItem {
  title: string;
  detail: string;
  birthdaySource: CalendarBirthdaySource;
}

function birthdayMoment(
  id: string,
  display: { title: string; detail: string },
  timeZone: string,
  kind: 'occasion-lead' | 'gift-ship-by' | 'morning-calendar-birthday',
  urgency: number,
) {
  const candidate = moment(
    kind,
    id,
    'occasion',
    Infinity,
    display.title,
    display.detail,
    '',
    timeZone,
    scoreEligibleMoment(kind === 'morning-calendar-birthday' ? 'occasion-lead' : kind, {
      urgency,
      confidence: 1,
      novelty: 1,
      preference: 1,
    }),
  );
  candidate.part.data.details = [];
  return candidate;
}

export function invitationReminderDisplay(item: InvitationReminder) {
  return {
    title: item.title,
    detail:
      item.emailReply || item.providerRsvp
        ? 'RSVP requested · no confirmed response on record'
        : 'RSVP requested · Check the invitation for how to respond.',
    ...(item.emailReply ? { invitationEmailReply: item.emailReply } : {}),
    ...(item.providerRsvp ? { invitationProviderRsvp: item.providerRsvp } : {}),
    ...(item.deadline ? { meta: `Reply by ${item.deadline}` } : {}),
    source: {
      label: 'Review invitation' as const,
      href: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(item.providerMessageId)}`,
    },
  };
}

export function schoolDeadlineDisplay(item: SchoolDeadlineCandidate) {
  const { cutoff, messageId, channelMessageId, providerMessageId } = item;
  return {
    title: cutoff.formName,
    detail: `Due ${new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(cutoff.iso))}`,
    date: cutoff.iso,
    precision: cutoff.precision,
    source: {
      href: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(providerMessageId)}`,
      messageId,
      channelMessageId,
      providerMessageId,
    },
  };
}

export interface RankedCalendarFinding {
  source: MorningCalendarFinding;
  startsAt: string;
  title: string;
  summary: string;
  nextStep: string;
}

export function selectMorningStack(input: {
  now: Date;
  timeZone: string;
  deliveries: readonly BriefingDelivery[];
  rankingV2?: boolean;
  rejectedCandidates?: ReadonlyMap<string, MorningStackActivityKind>;
  priorReceiptHolds?: ReadonlyMap<string, MorningStackActivityKind>;
  preferenceWeights?: ReadonlyMap<string, number>;
  groundedBill: GroundedBill | null;
  promiseNomination?: string | null;
  commitments: readonly Records['commitments'][];
  calendar: readonly EventSalience[];
  calendarFindings?: readonly RankedCalendarFinding[];
  calendarChanges?: readonly MorningCalendarChange[];
  calendarLeadKeys: ReadonlyMap<BriefingCalendarEvent, string>;
  alreadyLedCalendar: ReadonlySet<string>;
  schoolPickups: readonly BriefingSchoolPickupPublication[];
  schoolCare: readonly SchoolCareFinding[];
  morningWeather: readonly RankedMorningWeather[];
  birthdayReminders: readonly BirthdayReminder[];
  giftIdea?: BirthdayGiftReference | null;
  giftThanks?: GiftThankYouReference | null;
  calendarBirthdays: readonly CalendarBirthdayItem[];
  invitations: readonly InvitationReminder[];
  schoolDeadlines: readonly SchoolDeadlineCandidate[];
  displayEvent: (event: BriefingCalendarEvent) => BriefingCalendarEvent;
}) {
  const { now, timeZone } = input;
  const today = ownerLocalDay(timeZone, now);
  // Preserve the due-this-morning invoice even when timed items fill the stack.
  const bill = input.groundedBill;
  const invoice = bill
    ? (() => {
        const card = moment(
          'bill-due',
          bill.momentKey,
          'email',
          -Infinity,
          `Invoice ${bill.invoice.invoiceId}`,
          `${new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: bill.invoice.currency,
          }).format(bill.invoice.amountMinor / 100)} due today · ${bill.invoice.issuer}`,
          'Review the invoice.',
          timeZone,
          scoreEligibleMoment('bill-due', { urgency: 1, confidence: 1, novelty: 1, preference: 1 }),
        );
        return bill.paymentPage
          ? {
              ...card,
              part: {
                ...card.part,
                data: { ...card.part.data, billPaymentPage: bill.paymentPage },
              },
            }
          : card;
      })()
    : null;
  const shipments = input.deliveries.map(({ momentKey, shipmentReference, deliveryDate }) =>
    withDeliveryDate(
      moment(
        'delivery-today',
        momentKey,
        'email',
        Infinity,
        `Delivery ${shipmentReference} expected today`,
        `The carrier moved the delivery to ${deliveryDate}.`,
        'Is someone home?',
        timeZone,
        scoreEligibleMoment('delivery-today', {
          urgency: 0.5,
          confidence: 1,
          novelty: 1,
          preference: 1,
        }),
      ),
      deliveryDate,
    ),
  );
  const commitments = input.commitments.flatMap((row) => {
    if (!eligibleRankedPromise(row, now)) return [];
    const dueToday = ownerLocalDay(timeZone, row.dueAt) === today;
    if (!dueToday && !inMomentHorizon(row.dueAt, now, 'digest')) return [];
    const due = row.dueAt.toISOString();
    const revision = row.updatedAt;
    const action = commitmentCardBinding.safeParse({
      id: row.id,
      dueAt: due,
      expectedUpdatedAt:
        revision instanceof Date && Number.isFinite(+revision) ? revision.toISOString() : undefined,
    });
    const candidate = moment(
      'commitment-due',
      morningCommitmentKey(row),
      'commitment',
      input.promiseNomination === morningPromiseRevision(row) ? -1 : row.dueAt.getTime(),
      text(row.title),
      briefingCommitmentDue(row.dueAt, timeZone, now),
      text(row.nextAction),
      timeZone,
      scoreEligibleMoment('commitment-due', {
        urgency: row.dueAt <= now ? 1 : horizonUrgency(row.dueAt, now, 'digest'),
        confidence: Number(row.confidence),
        novelty: 1,
        preference: 1,
      }),
    );
    return [
      {
        ...candidate,
        part: {
          ...candidate.part,
          data: {
            ...candidate.part.data,
            urgencyLabel: dueToday ? candidate.part.data.urgencyLabel : 'Upcoming',
            // A repeated title is not a second step. Keep distinct instructions intact.
            details:
              collapseWhitespace(row.title) === collapseWhitespace(row.nextAction)
                ? []
                : candidate.part.data.details,
            ...(action.success ? { dueAt: due, commitmentAction: action.data } : {}),
          },
        },
      },
    ];
  });
  const calendar = input.calendar.filter(
    ({ event }) =>
      event.calendarId &&
      event.eventId &&
      event.status === 'confirmed' &&
      hasVerifiedEventStart(event) &&
      verifiedPersonalCommitment({ ...event }) &&
      Date.parse(event.start) >= now.getTime() &&
      ownerLocalDay(timeZone, new Date(event.start)) === today,
  );
  const weatherSources = new Set(
    input.morningWeather.map(({ source }) => weatherCalendarFacts(source)),
  );
  const eligibleEvents = calendar.flatMap(({ event, verifiedHouseholdOverlap }) =>
    !verifiedHouseholdOverlap && weatherSources.has(weatherCalendarFacts(event)) ? [] : [event],
  );
  const priorReceiptHolds = new Map(input.priorReceiptHolds);
  const alreadyLed = (event: BriefingCalendarEvent) => {
    const key = input.calendarLeadKeys.get(event);
    return key !== undefined && input.alreadyLedCalendar.has(key);
  };
  const unsaidEvents = eligibleEvents.filter((event) => !alreadyLed(event));
  if (eligibleEvents.length !== unsaidEvents.length) {
    // A changed copy can still produce a card. Attribute one prior receipt
    // only if it accounts for every eligible copy of this occurrence.
    for (const group of canonicalOccurrenceGroups(eligibleEvents)) {
      const first = group[0];
      if (!first || !group.every(alreadyLed)) continue;
      const key = input.calendarLeadKeys.get(first);
      if (key) priorReceiptHolds.set(key, 'morning-calendar');
    }
  }
  const calendarMoments = canonicalOccurrenceGroups(unsaidEvents).flatMap((group) => {
    const event = group.sort((a, b) =>
      `${a.calendarId}|${a.eventId}`.localeCompare(`${b.calendarId}|${b.eventId}`),
    )[0];
    if (!event) return [];
    const score = calendar.find((candidate) => candidate.event === event);
    if (!score) return [];
    const display = input.displayEvent(event);
    const key = createHash('sha256')
      .update(JSON.stringify([event.calendarId, event.eventId, event.start]))
      .digest('hex');
    return [
      moment(
        'morning-calendar',
        `morning-calendar:${key}`,
        'calendar',
        Date.parse(event.start),
        text(display.summary),
        `${ownerDateTime(event.start, timeZone, now)} · ${text(score.reasons.join(', '))}`,
        'Review the event in Calendar.',
        timeZone,
        scoreEligibleMoment('event-lead', {
          consequence: score.verifiedHouseholdOverlap ? 3 : 2,
          urgency: horizonUrgency(new Date(event.start), now, 'digest'),
          confidence: 1,
          novelty: 1,
          preference: 1,
        }),
        input.calendarLeadKeys.get(event),
      ),
    ];
  });

  const calendarFindings = (input.calendarFindings ?? []).map((finding) => {
    const candidate = moment(
      'conflict-proposal',
      finding.source.key,
      'event',
      Date.parse(finding.startsAt),
      finding.title,
      finding.summary,
      finding.nextStep,
      timeZone,
      scoreEligibleMoment('conflict-proposal', {
        urgency: horizonUrgency(new Date(finding.startsAt), now, 'digest'),
        confidence: 1,
        novelty: 1,
        preference: 1,
      }),
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: {
          ...candidate.part.data,
          urgencyLabel: 'Check coverage',
          startsAt: finding.startsAt,
        },
      },
    };
  });
  // The saved shell carries no provider details. Chat resolves the exact selected source.
  const calendarChanges = (input.calendarChanges ?? []).map(({ key, startsAt }) =>
    moment(
      'change-digest',
      key,
      'event',
      Date.parse(startsAt),
      'Calendar changed',
      '',
      'Check the updated calendar.',
      timeZone,
      scoreEligibleMoment('change-digest', {
        urgency: horizonUrgency(new Date(startsAt), now, 'digest'),
        confidence: 1,
        novelty: 1,
        preference: 1,
      }),
    ),
  );
  const schoolPickups = input.schoolPickups
    .filter((row) => briefingSchoolPickupIsCurrent(row, timeZone, now))
    .map((row) => {
      const { title, detail, ...source } = schoolPickupDisplay(row);
      const due = new Date(row.pickupAt);
      const candidate = moment(
        'morning-school-pickup',
        morningSchoolPickupKey(row),
        'school',
        +due,
        title,
        detail,
        'Check today’s pickup plan.',
        row.timeZone,
        scoreEligibleMoment('school-day-change', {
          urgency: horizonUrgency(due, now, 'digest'),
          confidence: 1,
          novelty: 1,
          preference: 1,
        }),
      );
      return {
        ...candidate,
        part: { ...candidate.part, data: { ...candidate.part.data, ...source } },
      };
    });
  const schoolCare = input.schoolCare
    .filter(({ source }) => briefingSchoolCareIsCurrent(source, timeZone, now))
    .map(({ item, source }) => {
      const due = new Date(source.endsAt);
      const candidate = moment(
        'morning-school-care',
        morningSchoolCareKey({ item, source }),
        'school',
        +due,
        text(item.title),
        text(item.detail),
        'Check the saved care plan.',
        source.schoolTimeZone,
        scoreEligibleMoment('break-coverage', {
          urgency: horizonUrgency(due, now, 'digest'),
          confidence: 1,
          novelty: 1,
          preference: 1,
        }),
      );
      return {
        ...candidate,
        part: {
          ...candidate.part,
          data: {
            ...candidate.part.data,
            schoolCareOccurrence: {
              date: source.schoolDay,
              revision: source.plan.revision,
              endsAt: source.endsAt,
            },
          },
        },
      };
    });
  const weatherMoments = input.morningWeather.map(({ item, evidence }) => {
    const startsAt = new Date(evidence.eventStartsAt);
    const candidate = moment(
      'weather-impact',
      morningWeatherCardId(today, evidence.occurrence),
      'weather',
      +startsAt,
      text(item.title),
      text(item.meta ?? ''),
      text(item.detail ?? 'Check the organizer’s rain plan.'),
      item.weatherImpact.timeZone,
      scoreEligibleMoment('weather-impact', {
        urgency: horizonUrgency(startsAt, now, 'digest'),
        confidence: 1,
        novelty: 1,
        preference: 1,
      }),
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: {
          ...candidate.part.data,
          weatherImpact: item.weatherImpact,
          startsAt: startsAt.toISOString(),
        },
      },
    };
  });

  const birthdays = input.birthdayReminders.map((source) => {
    const shipping = source.stage === 'ship' || source.stage === 'ship-ahead';
    const candidate = birthdayMoment(
      morningBirthdayKey(source),
      birthdayReminderDisplay(source),
      timeZone,
      shipping ? 'gift-ship-by' : 'occasion-lead',
      source.stage === 'ship' || source.stage === 'wish' ? 1 : 0.5,
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: {
          ...candidate.part.data,
          occasionReminder: {
            occasionId: source.occasionId,
            occurrence: source.occurrence,
            due: source.due,
            stage: source.stage,
            ...(source.shipBy ? { shipBy: source.shipBy } : {}),
          },
        },
      },
    };
  });

  const calendarBirthdays = input.calendarBirthdays.map((item) => {
    const candidate = birthdayMoment(
      morningCalendarBirthdayKey(item.birthdaySource),
      item,
      timeZone,
      'morning-calendar-birthday',
      1,
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: { ...candidate.part.data, birthdaySource: item.birthdaySource },
      },
    };
  });
  // Names and gift details are resolved only when the authenticated owner opens the saved chat.
  const giftIdeas = input.giftIdea
    ? [
        moment(
          'occasion-lead',
          morningGiftIdeaKey(input.giftIdea),
          'occasion',
          civilMidnight(input.giftIdea.due, timeZone),
          'Birthday gift idea',
          '',
          'Review the gift idea.',
          timeZone,
          scoreEligibleMoment('occasion-lead', {
            urgency: 0.5,
            confidence: 1,
            novelty: 1,
            preference: 1,
          }),
        ),
      ]
    : [];
  const giftThanks = input.giftThanks
    ? [
        moment(
          'thank-you',
          morningGiftThanksKey(input.giftThanks),
          'occasion',
          civilMidnight(input.giftThanks.arrival, timeZone),
          'Gift thank-you',
          '',
          'Send a thank-you when you’re ready.',
          timeZone,
          scoreEligibleMoment('thank-you', {
            urgency: 0.5,
            confidence: 1,
            novelty: 1,
            preference: 1,
          }),
        ),
      ]
    : [];
  // Date-only deadlines use the owner's civil boundary for ranking.
  // Keep the original date in the card because the source supplied no time.
  const invitations = input.invitations.map((item) => {
    const { title, detail, meta, ...actions } = invitationReminderDisplay(item);
    const due = item.deadline ? civilMidnight(item.deadline, timeZone) : Infinity;
    // A qualifying first reminder has its own 48-hour urgency even when the
    // invitation has no confirmed deadline or the deadline is far away.
    const urgency =
      item.deadline === today ? 1 : Math.max(0.5, horizonUrgency(new Date(due), now, 'digest'));
    const candidate = moment(
      'rsvp-pending',
      item.momentKey,
      'invitation',
      due,
      title,
      detail,
      '',
      timeZone,
      scoreEligibleMoment('rsvp-pending', {
        urgency,
        confidence: 1,
        novelty: 1,
        preference: 1,
      }),
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: {
          ...candidate.part.data,
          ...actions,
          meta,
          details: item.deadline ? [{ label: 'Reply by', value: item.deadline }] : [],
        },
      },
    };
  });
  const schoolDeadlines = input.schoolDeadlines.map((item) => {
    const { title, detail, date, precision, source } = schoolDeadlineDisplay(item);
    const due = civilMidnight(date, timeZone);
    const candidate = moment(
      'school-form-deadline',
      schoolDeadlineMomentKey(item),
      'school',
      due,
      title,
      detail,
      '',
      timeZone,
      scoreMoment({
        consequence: 2,
        urgency: date === today ? 1 : horizonUrgency(new Date(due), now, 'digest'),
        confidence: 1,
        novelty: 1,
        preference: 1,
      }),
    );
    return {
      ...candidate,
      part: {
        ...candidate.part,
        data: {
          ...candidate.part.data,
          urgencyLabel: 'Upcoming',
          details: [],
          date,
          precision,
          source,
        },
      },
    };
  });

  const ranked = [
    ...(invoice ? [invoice] : []),
    ...shipments,
    ...commitments,
    ...calendarMoments,
    ...calendarFindings,
    ...calendarChanges,
    ...schoolPickups,
    ...schoolCare,
    ...weatherMoments,
    ...birthdays,
    ...calendarBirthdays,
    ...giftIdeas,
    ...giftThanks,
    ...invitations,
    ...schoolDeadlines,
  ]
    .map((candidate) =>
      input.rankingV2
        ? {
            ...candidate,
            score: weightMomentScore(
              candidate.score,
              input.preferenceWeights?.get(candidate.activityKind) ?? 1,
            ),
          }
        : candidate,
    )
    .sort((a, b) => {
      // A verified invoice due this morning and an explicit current Dream nomination
      // retain their reserved places. The remaining seven-card capacity uses common scoring.
      if (a.due < 0 || b.due < 0)
        return a.due - b.due || a.part.data.id.localeCompare(b.part.data.id);
      return (
        (input.rankingV2 ? b.score - a.score : 0) ||
        a.due - b.due ||
        a.part.data.id.localeCompare(b.part.data.id)
      );
    });
  const seen = new Set<string>();
  const selected = ranked
    .filter(({ score, part }) => {
      if ((input.rankingV2 && score <= 0) || seen.has(part.data.id)) return false;
      seen.add(part.data.id);
      return true;
    })
    .slice(0, MAX_MORNING_STACK_CARDS);
  const selectedIds = new Set(selected.map(({ part }) => part.data.id));
  const candidates = new Map<string, (typeof ranked)[number]>();
  for (const candidate of ranked) {
    const id = candidate.part.data.id;
    const previous = candidates.get(id);
    if (!previous || (input.rankingV2 && previous.score <= 0 && candidate.score > 0))
      candidates.set(id, candidate);
  }
  const counts = new Map<MorningStackActivityKind, RankedMorningCandidateCount>();
  // This map stays local to one composition. Only aggregate counts enter a
  // saved briefing. A change of rank does not remove an eligible occurrence.
  const publicationCandidates = new Map<string, MorningStackActivityKind>();
  for (const [id, candidate] of candidates) {
    const kind = candidate.activityKind;
    if (supportsMorningPublicationHold(kind)) publicationCandidates.set(id, kind);
    const row = counts.get(kind) ?? { kind, produced: 0, capacityHeld: 0, scoreHeld: 0 };
    row.produced++;
    if (!selectedIds.has(id)) {
      if (input.rankingV2 && candidate.score <= 0) row.scoreHeld++;
      else row.capacityHeld++;
    }
    counts.set(kind, row);
  }
  const publicationHolds = new Map<string, MorningStackActivityKind>();
  for (const [id, kind] of input.rejectedCandidates ?? []) {
    if (candidates.has(id) || !supportsMorningPublicationHold(kind)) continue;
    publicationHolds.set(id, kind);
    publicationCandidates.set(id, kind);
    const row: RankedMorningCandidateCount = counts.get(kind) ?? {
      kind,
      produced: 0,
      capacityHeld: 0,
      scoreHeld: 0,
    };
    row.produced++;
    row.publicationHeld = (row.publicationHeld ?? 0) + 1;
    counts.set(kind, row);
  }
  // Rebuild these totals on every selection. They do not occupy a slot
  // or become new publication candidates during a refresh.
  for (const [id, kind] of priorReceiptHolds) {
    if (candidates.has(id) || publicationHolds.has(id)) continue;
    const row: RankedMorningCandidateCount = counts.get(kind) ?? {
      kind,
      produced: 0,
      capacityHeld: 0,
      scoreHeld: 0,
    };
    row.produced++;
    row.priorReceiptHeld = (row.priorReceiptHeld ?? 0) + 1;
    counts.set(kind, row);
  }
  return {
    publicationCandidates,
    publicationHolds,
    activity: [...counts.values()],
    cards: selected.map(({ part }) => part),
    calendarLeadKeys: selected.flatMap(({ calendarLeadKey }) =>
      calendarLeadKey ? [calendarLeadKey] : [],
    ),
  };
}
