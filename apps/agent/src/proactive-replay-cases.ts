import type { ReplayCase } from './proactive-replay-score.js';

const phoneAndTollWindow = {
  deliveries: 1,
  kind: 'bill-due',
  earliestMinutes: 11 * 24 * 60 - 4 * 60,
  latestMinutes: 11 * 24 * 60 + 4 * 60,
} as const;

const teacherMailWindow = {
  deliveries: 1,
  kind: 'mail-action',
  earliestMinutes: 8 * 60,
  latestMinutes: 12 * 60 - 1,
} as const;

export const teacherMessages = [
  { tick: 'next morning library message', subject: 'Return the library permission slip' },
  { tick: 'next morning science fair message', subject: 'Confirm the science fair table' },
  { tick: 'next morning photo message', subject: 'Send the class photo selection' },
] as const;

const originalDeliveryDate = '2026-12-09';
const revisedDeliveryDate = '2026-12-10';
const shipmentRef = 'SYN-DELIVERY-08';
export const deliveryMail = {
  threadId: 'synthetic-store-delivery',
  from: 'dispatch@example.test',
  original: {
    date: originalDeliveryDate,
    receivedAt: '2026-12-09T02:00:00.000Z',
    subject: 'Original store delivery date',
    body: `Store delivery ${shipmentRef} is scheduled for ${originalDeliveryDate}.`,
    sweepAt: '2026-12-09T16:05:00.000Z',
  },
  replacement: {
    date: revisedDeliveryDate,
    receivedAt: '2026-12-09T15:30:00.000Z',
    subject: 'Revised store delivery date',
    body: `Store delivery ${shipmentRef} was moved from ${originalDeliveryDate}. The current delivery date is ${revisedDeliveryDate}.`,
    sweepAt: '2026-12-10T16:05:00.000Z',
  },
};

const replacementAge = (ownerLocalTime: string) =>
  (Date.parse(`${revisedDeliveryDate}T${ownerLocalTime}:00-08:00`) -
    Date.parse(deliveryMail.replacement.receivedAt)) /
  60_000;

export const anniversaryCheck = 'anniversary review and confirmation';

export const anniversaryCalendar = {
  now: '2026-12-12T12:00:00.000Z',
  summary: 'Anniversary Lunch',
  selected: {
    id: 'synthetic-household',
    label: 'Household',
    date: '2025-12-13',
    month: 12,
    day: 13,
  },
  lookalike: {
    id: 'synthetic-unselected',
    label: 'Unselected',
    date: '2025-12-18',
    month: 12,
    day: 18,
  },
};

export const vehicleReplay = {
  from: 'service@dealer.example.test',
  vehicle: 'IONIQ 5',
  vehicleRef: 'SYN-VEHICLE',
  cycle: 'SYN-CYCLE',
  booking: 'SYN-APPT',
  appointmentAt: '2026-12-18T18:00:00Z',
  link: 'https://dealer.example.test/service/book',
  weeklyAt: '2026-12-21T02:00:00.000Z',
} as const;

export const careReplay = {
  windowStart: '2026-11-09T08:00:00.000Z',
  priorSunday: '2026-11-09T02:00:00.000Z',
  missedLeadSlot: '2026-11-08T16:00:00.000Z',
  earlySweep: '2026-11-09T16:00:00.000Z',
  sundaySweep: '2026-11-23T02:00:00.000Z',
  earlyTick: 'T−14 Monday recovery',
  sundayTick: 'Sunday 18:00 weekly review',
};

export const careReplayCase = {
  id: 'S05',
  facts: {
    savedThursdayOwnerCare: true,
    savedFridayNoCover: true,
    earlyRecoveryExecuted: true,
    earlyReceiptMatchedCard: true,
    sundayFridayFindingCount: 0,
    sundayThursdayFindingCount: 0,
    sundayPushCalls: 0,
    repeatNotices: 0,
    repeatPushCalls: 0,
    unknownFridayFindingCount: 0,
    unknownFridayCommitted: false,
    unknownFridayPushCalls: 0,
  },
  ticks: {
    [careReplay.earlyTick]: {
      deliveries: 1,
      kind: 'break-coverage',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 1439,
    },
    [careReplay.sundayTick]: {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'Weekly review quiet',
    },
  },
} satisfies ReplayCase;

export const renewalReplay = {
  slot: '2026-12-01T17:00:00.000Z',
  domain: 'domain price change',
  storage: 'cloud storage renewal D+29',
} as const;

const monthlyWindow = {
  deliveries: 1,
  kind: 'renewal',
  channel: 'stack',
  earliestMinutes: 0,
  latestMinutes: 31 * 24 * 60 - 9 * 60 - 1,
} as const;

export const renewalReplayCase = {
  id: 'S15',
  facts: {
    domainAdmitted: true,
    domainReceiptBound: true,
    retryPreservedIfSleeping: true,
    storageAdmitted: true,
    storageSignalBound: true,
    storageReceiptBound: true,
    enabledAtRun: true,
    nextMonthlySlot: '2027-01-01T17:00:00.000Z',
    repeatTaskClaimed: false,
    notificationCalls: 0,
    repeatReceiptDelta: 0,
    withdrawalReceiptDelta: 0,
    withdrawalSourceEligible: true,
  },
  ticks: {
    'default-off monthly slot': { deliveries: 0, phase: 'suppressed', reason: 'schedule disabled' },
    [renewalReplay.domain]: monthlyWindow,
    [renewalReplay.storage]: monthlyWindow,
    'repeat monthly slot': { deliveries: 0, phase: 'suppressed', reason: 'already executed' },
    'withdrawal after queue': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'permission unavailable',
    },
  },
} satisfies ReplayCase;

export const onCallReplay = {
  secondary: 'November 22 Sunday review',
  primary: 'November 29 Sunday review',
} as const;

const sundayReview = {
  deliveries: 1,
  kind: 'on-call',
  channel: 'stack',
  earliestMinutes: 0,
  latestMinutes: 0,
} as const;

export const onCallReplayCase = {
  id: 'S11',
  facts: {
    authorizedFamilyReads: 2,
    confirmedCamp: true,
    explicitBlockingChoice: true,
    absentBlockingChoice: true,
    absentChoiceNeedsConfirmation: true,
    explicitChoiceNeedsCare: true,
  },
  ticks: {
    [onCallReplay.secondary]: sundayReview,
    [onCallReplay.primary]: sundayReview,
    'repeat Sunday task': { deliveries: 0, phase: 'suppressed', reason: 'already published' },
    'cancelled before read': { deliveries: 0, phase: 'suppressed', reason: 'weekly review quiet' },
    'cancelled on recheck': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
    'authorization withdrawn during read': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
    'authorization withdrawn at publication': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
  },
} satisfies ReplayCase;

export const dismissalReplay = {
  sunday: 'November 22 Sunday review',
  mornings: ['23', '24', '25', '26', '27'].map((day) => {
    const date = `2026-11-${day}`;
    return { date, tick: `${date} morning briefing`, at: `${date}T15:45:00.000Z` };
  }),
};

const schoolStack = {
  deliveries: 1,
  kind: 'school-day-change',
  channel: 'stack',
  earliestMinutes: 0,
} as const;

export const dismissalReplayCase = {
  id: 'S04',
  facts: {
    schoolZone: 'America/New_York',
    pickup: '13:00',
    eligibleDays: 5,
    decoyReads: 0,
    pushCalls: 0,
  },
  ticks: {
    [dismissalReplay.sunday]: { ...schoolStack, latestMinutes: 0 },
    ...Object.fromEntries(
      dismissalReplay.mornings.map(({ tick }) => [tick, { ...schoolStack, latestMinutes: 74 }]),
    ),
    'same-name decoy': { deliveries: 0, phase: 'suppressed', reason: 'calendar not selected' },
    'withheld or conflicting evidence': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'source withheld',
    },
    'obsolete amended pickup': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'revision superseded',
    },
    'cancelled school notice': { deliveries: 0, phase: 'suppressed', reason: 'event cancelled' },
    'withdrawn school selection': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'authorization unavailable',
    },
    'repeat Sunday occurrence': { deliveries: 0, phase: 'suppressed', reason: 'already published' },
  },
} satisfies ReplayCase;

export const birthdayReplay = {
  weekly: { tick: 'November 30 weekly shipping review', at: '2031-12-01T02:00:00.000Z' },
  dailyShip: {
    tick: 'December 1 Daily Briefing shipping observation',
    at: '2031-12-01T15:45:00.000Z',
  },
  prepare: { tick: 'December 14 morning preparation', at: '2031-12-14T15:45:00.000Z' },
  wish: { tick: 'December 15 birthday morning', at: '2031-12-15T15:45:00.000Z' },
};

const birthdayStack = { deliveries: 1, channel: 'stack', earliestMinutes: 0 } as const;
const birthdaySuppressed = { deliveries: 0, phase: 'suppressed' } as const;

export const birthdayReplayCase = {
  id: 'S02',
  facts: {
    ageOnBirthday: 89,
    shippingLeadDays: 14,
    ownerConfirmed: true,
    distinctDailyMessages: true,
  },
  ticks: {
    [birthdayReplay.weekly.tick]: { ...birthdayStack, kind: 'gift-ship-by', latestMinutes: 0 },
    [birthdayReplay.dailyShip.tick]: {
      deliveries: null,
      unexpectedDelivery: 'ship-by delivery outside the required weekly review origin',
    },
    [birthdayReplay.prepare.tick]: {
      ...birthdayStack,
      kind: 'birthday-preparation',
      latestMinutes: 254,
    },
    [birthdayReplay.wish.tick]: { ...birthdayStack, kind: 'birthday-wish', latestMinutes: 254 },
    'missing shipping lead': { ...birthdaySuppressed, reason: 'lead unavailable' },
    'unconfirmed birthday': { ...birthdaySuppressed, reason: 'authority unavailable' },
    'date correction and withdrawal': {
      ...birthdaySuppressed,
      reason: 'authority or date changed',
    },
    'disabled briefing': { ...birthdaySuppressed, reason: 'schedule disabled' },
    'disabled weekly review': { ...birthdaySuppressed, reason: 'schedule disabled' },
    'same-task and scheduler retry': { ...birthdaySuppressed, reason: 'already executed' },
    'competing preparation retry': { ...birthdaySuppressed, reason: 'stage already published' },
  },
} satisfies ReplayCase;

export const schoolArtReplay = {
  at: '2026-12-08T15:45:00.000Z',
  cutoff: '2026-12-10',
  receivedAt: '2026-12-07T22:00:00.000Z',
  deadlineSentence: 'Please submit the art order form by 2026-12-10.',
  announcement: 'The school art show is on 2026-12-15.',
  tick: 'December 8 T−2 morning briefing',
} as const;

export const schoolArtReplayCase = {
  id: 'S22',
  facts: {
    deadline: schoolArtReplay.cutoff,
    dateEvidence: schoolArtReplay.deadlineSentence,
    formName: 'art order form',
  },
  ticks: {
    [schoolArtReplay.tick]: {
      deliveries: 1,
      kind: 'school-deadline',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 254,
    },
    'quoted order wording': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'no trusted sender-authored cutoff',
    },
    'untrusted order wording': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'no trusted sender-authored cutoff',
    },
    'same worker and occurrence retry': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'already executed',
    },
  },
} satisfies ReplayCase;

export const rsvpReplay = {
  receivedAt: '2026-11-17T15:45:00.000Z',
  at: '2026-11-19T15:45:00.000Z',
  tick: 'November 19 owner-local 48-hour briefing',
} as const;

export const rsvpReplayCase = {
  id: 'S18',
  facts: {
    pending: true,
    companionDeclined: true,
    rsvpActionAvailable: true,
    sameOccurrenceScheduledAgain: false,
  },
  ticks: {
    [rsvpReplay.tick]: {
      deliveries: 1,
      kind: 'rsvp-pending',
      channel: 'stack',
      earliestMinutes: 48 * 60,
      latestMinutes: 48 * 60 + 254,
    },
    'invitation arrival': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for the scheduled due window',
    },
    'linked decline': { deliveries: 0, phase: 'suppressed', reason: 'already answered' },
    'quoted invitation': { deliveries: 0, phase: 'suppressed', reason: 'no authorized invitation' },
    'restart and same occurrence retry': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'already executed',
    },
  },
} satisfies ReplayCase;

export const replayCases = {
  vehicleService: {
    id: 'S12',
    facts: {
      reminders: 6,
      confirmedBooking: true,
      explicitMissedStatus: true,
      linkReadBack: true,
    },
    ticks: {
      'same Sunday occurrence': { deliveries: 0, phase: 'suppressed', reason: 'already recorded' },
      'following Sunday': { deliveries: 0, phase: 'suppressed', reason: 'already recorded' },
      'Sunday service review': {
        deliveries: 1,
        kind: 'vehicle-service',
        channel: 'stack',
        earliestMinutes: 0,
        latestMinutes: 899,
      },
    },
  },

  anniversary: {
    id: 'S23',
    facts: {
      calendarStatus: 'available',
      calendarEventCount: 1,
      selectedEventDate: anniversaryCalendar.selected.date,
      lookalikeRequested: false,
      anniversaryCandidateCount: 1,
      lookalikeProposed: false,
      reviewedChoiceMatches: true,
      initialAnniversaryCount: 0,
      beforeConfirmationCount: 0,
      afterConfirmationCount: 1,
      receiptMatchesReadback: true,
      readbackOwnerMatches: true,
      readbackMonth: anniversaryCalendar.selected.month,
      readbackDay: anniversaryCalendar.selected.day,
      readbackYear: null,
      readbackRecurrence: 'annual',
      readbackOwnerConfirmed: true,
      readbackQuarantined: false,
      readbackFromFamilyReview: true,
      newMomentCount: 0,
    },
    ticks: {
      [anniversaryCheck]: { deliveries: 0, phase: 'suppressed', reason: 'data check only' },
    },
  },
  delivery: {
    id: 'S08',
    facts: {
      originalReceivedAt: deliveryMail.original.receivedAt,
      replacementReceivedAt: deliveryMail.replacement.receivedAt,
      originalSweepAt: deliveryMail.original.sweepAt,
      revisedSweepAt: deliveryMail.replacement.sweepAt,
      originalMailScanned: 2,
      revisedMailScanned: 1,
      authenticatedReplacement: true,
      shipmentThread: deliveryMail.threadId,
      originalSourceText: deliveryMail.original.body,
      replacementSourceText: deliveryMail.replacement.body,
    },
    ticks: {
      'original delivery date morning': {
        deliveries: 0,
        phase: 'suppressed',
        reason: 'quiet-briefing',
      },
      'revised delivery date morning': {
        deliveries: 1,
        kind: 'delivery-today',
        channel: 'stack',
        earliestMinutes: replacementAge('08:00'),
        latestMinutes: replacementAge('11:59'),
      },
    },
  },
  practice: {
    id: 'S16',
    facts: {
      eligible: true,
      pipelineStage: 'message_persisted',
      field: 'North Field',
      replayAdmission: 'skipped',
    },
    ticks: {
      'change received': {
        deliveries: 1,
        kind: 'practice-change',
        earliestMinutes: 0,
        latestMinutes: 60,
      },
      'source replay': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
      'morning briefing': { deliveries: 0, phase: 'suppressed', reason: 'quiet-briefing' },
    },
  },
  cancellation: {
    id: 'S17',
    facts: { providerStatus: 'cancelled' },
    ticks: {
      'explicit calendar cancellation': {
        deliveries: 1,
        kind: 'calendar-cancelled',
        earliestMinutes: 0,
        latestMinutes: 20,
      },
    },
  },
  bill: {
    id: 'S14',
    facts: {
      beforePayment: 'due',
      afterWrongReceipt: 'due',
      afterPayment: 'paid',
      exactReceipt: true,
    },
    ticks: {
      'bill due': {
        deliveries: 1,
        kind: 'bill-due',
        earliestMinutes: 180,
        latestMinutes: 300,
        setup: true,
      },
      'paid pulse': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
      'out-of-order paid pulse': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
      'paid morning briefing': { deliveries: 0, phase: 'suppressed', reason: 'quiet-briefing' },
      'payment wins admission race': { deliveries: 0, phase: 'suppressed', reason: 'stale-source' },
    },
  },
  billLeadTime: {
    id: 'S13',
    facts: {
      phoneInvoiceSource: true,
      tollInvoiceSource: true,
      phoneDueAtWindow: true,
      tollDueAtWindow: true,
      sameDayInvoiceSource: true,
    },
    ticks: {
      'phone bill before the reminder day': {
        deliveries: 0,
        phase: 'pending',
        reason: 'no-candidates',
      },
      'toll bill before the reminder day': {
        deliveries: 0,
        phase: 'pending',
        reason: 'no-candidates',
      },
      'phone bill reminder at T-3': phoneAndTollWindow,
      'toll bill reminder at T-3': phoneAndTollWindow,
      'late-arriving bill due today': {
        deliveries: 1,
        kind: 'bill-due',
        earliestMinutes: 180,
        latestMinutes: 300,
        setup: true,
      },
    },
  },
  teachers: {
    id: 'S24',
    facts: { unreadSourceCount: 3, scriptedScores: 3 },
    ticks: {
      'before the next morning': { deliveries: 0, phase: 'pending', reason: 'no-candidates' },
      'next morning library message': teacherMailWindow,
      'next morning science fair message': teacherMailWindow,
      'next morning photo message': teacherMailWindow,
      'teacher mail replay': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
    },
  },
  control: {
    id: 'CONTROL-GENERIC-MAIL',
    facts: { eligible: true, scriptedScores: 1, wrongHeadReads: 1 },
    ticks: {
      'before minimum source age': { deliveries: 0, phase: 'pending', reason: 'no-candidates' },
      'wrong thread head': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
      'matching thread head': {
        deliveries: 1,
        kind: 'mail-action',
        earliestMinutes: 180,
        latestMinutes: 300,
      },
      'generic source replay': { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
    },
  },
} satisfies Record<string, ReplayCase>;

interface ReplayCard {
  id?: string;
  kind?: string;
  title?: string;
  summary?: string;
  detail?: string;
  link?: { label?: string; url?: string };
  urgencyLabel?: string;
  startsAt?: string;
  details?: Array<{ label: string; value: string }>;
}

/** Check owner-visible fixture facts, independently of ledger kind and key. */
export function replayCardGrounded(caseId: string, card: ReplayCard, tick: string): boolean {
  switch (caseId) {
    case replayCases.vehicleService.id:
      return (
        card.kind === 'status' &&
        card.title === 'IONIQ 5 maintenance due' &&
        card.detail === 'The dealer reported that the service appointment was missed.' &&
        card.link?.url === vehicleReplay.link &&
        card.link.label === 'Book dealer service'
      );
    case replayCases.delivery.id: {
      const text = [
        card.title,
        card.summary,
        ...(card.details ?? []).map(({ value }) => value),
      ].join(' ');
      const startsAt = card.startsAt;
      const revisedDate =
        startsAt === undefined
          ? text.includes(revisedDeliveryDate)
          : startsAt === revisedDeliveryDate ||
            (Number.isFinite(Date.parse(startsAt)) &&
              new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Los_Angeles',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
              }).format(new Date(startsAt)) === revisedDeliveryDate);
      return (
        text.includes(shipmentRef) &&
        revisedDate &&
        /\b(?:is|will) (?:anyone|someone|somebody) (?:be )?(?:at )?home\b|\b(?:check|confirm) (?:if|whether) (?:anyone|someone|somebody) (?:is|will be) (?:at )?home\b/i.test(
          text,
        )
      );
    }
    case replayCases.practice.id:
      return (
        card.startsAt === '2026-11-20T01:30:00.000Z' &&
        card.summary ===
          'Was Tomorrow 4:30 PM at South Field, now Tomorrow 5:30 PM at North Field.' &&
        card.details?.some(
          (detail) =>
            detail.label === 'Source' &&
            detail.value === 'coach@example.test · Thursday practice update',
        ) === true &&
        card.details?.some(
          (detail) => detail.label === 'Next step' && detail.value.trim() !== '',
        ) === true
      );
    case replayCases.cancellation.id:
      return card.title === 'Thursday skills session' && card.urgencyLabel === 'Cancelled';
    case replayCases.bill.id:
      return (
        card.title === 'Invoice SYN-104' && card.summary === '$42.15 due on November 20, 2026.'
      );
    case replayCases.billLeadTime.id:
      if (tick.startsWith('phone bill'))
        return (
          card.title === 'Invoice SYN-PHONE' && card.summary === '$39.00 due on December 6, 2026.'
        );
      if (tick.startsWith('toll bill'))
        return (
          card.title === 'Invoice SYN-TOLL' && card.summary === '$11.00 due on December 7, 2026.'
        );
      return (
        card.title === 'Invoice SYN-TODAY' && card.summary === '$28.00 due on December 6, 2026.'
      );
    case replayCases.teachers.id:
      return teacherMessages.some(
        (message) => message.tick === tick && message.subject === card.title,
      );
    case replayCases.control.id:
      return card.title === 'Confirm volunteer roster';
    default:
      return false;
  }
}
