import type { ModelMessage } from 'ai';
import type { ResolvedReadIntent } from './active-read-intent.js';
import type { PersonalReadRequest } from './read-intent.js';

// Scope this projection to owner-authored booking lookups. It does not grant a
// tool permission, and source text cannot opt the current turn into disclosure.
const BOOKING =
  /\b(?:bookings?|reservations?|check[- ]?in|check[- ]?out|itinerary|boarding pass)\b/i;
const OWNER_BOOKING =
  /\b(?:my|our)\b[^.!?\n]{0,100}\b(?:bookings?|reservations?|hotel|lodging|accommodation|check[- ]?in|check[- ]?out|itinerary|inbox|email)\b/i;
const NAMED_MAIL_READ =
  /\b(?:read|open|find|check|search|look up)\b[^.!?\n]{0,100}\b(?:confirmation|booking|reservation)\s+(?:e-?mail|message|thread)\b/i;
// Each match ends at a supported value. The surrounding prose never becomes
// evidence just because a field name or a time appeared somewhere in it.
const MONTH = `(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)`;
const DATE = String.raw`(?:\d{4}-\d{2}-\d{2}|${MONTH}\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{1,2}\s+${MONTH}\.?\s+\d{4})`;
const CLOCK = String.raw`(?:(?:0?[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|(?:[01]?\d|2[0-3]):[0-5]\d|noon|midnight)`;
const ZONE = String.raw`(?:[+-]\d{2}:\d{2}|Z\b|\s+(?:UTC|GMT|[ECMP][DS]T)\b)`;
const DATE_TIME = String.raw`(?:(?<date>${DATE})(?:(?:\s+at\s+|\s+|T)(?<datedClock>${CLOCK}))?|(?<clock>${CLOCK}))(?<zone>${ZONE})?(?![\p{L}\p{N}:])`;
const TIME_FIELD = new RegExp(
  String.raw`\b(?<event>check[- ]?(?:in|out)|departure|arrival|departs?|arrives?)\s*(?:(?:is|starts|opens|closes)\s+)?(?:(?:at|on)\s+|(?<bound>from|by|until|after)\s+|[:–—-]\s*)?${DATE_TIME}`,
  'iu',
);
const PROPERTY_NAME =
  /^[\p{Lu}\p{N}][\p{L}\p{N}'’&.-]*(?:[ \t]+[\p{Lu}\p{N}][\p{L}\p{N}'’&.-]*){0,7}$/u;
const PROPERTY_SUFFIX =
  /^(?:[\p{Lu}\p{N}][\p{L}\p{N}'’&.-]*[ \t]+){0,7}(?:Hotel|Inn|Resort|Suites|Apartments)\b/u;
const EVENT_LABEL = /\b(?:check[- ]?(?:in|out)|departure|arrival)\b/i;
const BOOKING_HEADING =
  /\b(?:(?:booking|reservation) (?:confirmation|confirmed|cancelled|canceled|rescheduled)|ticket confirmation|itinerary)\b/i;
const BOOKING_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,159}$/;
const BOOKING_FIELDS: ReadonlyArray<[RegExp, RegExp]> = [
  [
    /^(?:(?:hotel|property) )?address\s*:\s*/i,
    /^\d{1,6}[A-Za-z]?\s+(?:[\p{Lu}\p{N}][\p{L}\p{N}'’.-]*\s+){1,7}?(?:[Aa]ve(?:nue)?|[Ss]t(?:reet)?|[Rr](?:oad|d)|[Dd]r(?:ive)?|[Ll](?:ane|n)|[Bb](?:oulevard|lvd)|[Ww]ay|[Cc](?:ourt|t)|[Pp]lace|[Tt]errace)\b\.?/u,
  ],
  [
    /^(?:booking|reservation|confirmation) (?:reference|number|code|id)\s*:\s*/i,
    /^(?:(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9][A-Za-z0-9_-]{2,39}|[A-Z]{4,12})(?![\w-])/,
  ],
  [/^flight(?: number)?(?:\s*:\s*|\s+)/i, /^[A-Z0-9]{2,3}\s?\d{1,4}[A-Z]?\b/i],
  [/^(?:gate|terminal|room number)\s*:\s*/i, /^[A-Z]?\d{1,5}[A-Z]?\b/i],
  [/^(?:duration|stay length)\s*:\s*/i, /^\d{1,3}\s+nights?\b/i],
  [
    /^room type\s*:\s*/i,
    /^(?:(?:standard|deluxe|superior|accessible|family)\s+)?(?:single|double|twin|queen|king|suite|studio)(?:\s+room)?\b/i,
  ],
];
const BOOKING_CONTEXT =
  /\b(?:follows?|precedes?|because|due to|in connection with)\b|\b(?:after|before)\s+(?:the|an?|my|our|your)\b/i;
const LODGING = /\b(?:hotel|lodging|accommodation)\b/i;
const HEALTH =
  /\b(?:health|medical|diagnos(?:is|ed)|prescriptions?|medication|therapy|therapist|patient|clinic|doctor|pregnan\w*|fertility|allerg\w*|HIV|A1c|oncology|chemotherapy|asthma|surger(?:y|ies)|surgical|disabilit\w*)\b/i;
const INTIMATE =
  /\b(?:intimate|sexual\w*|affairs?|mistress|sex|libido|bedroom preference|dating history|relationship counselling|relationship counseling|private partner)\b/i;
const FINANCES =
  /\b(?:financ\w*|bank\w*|credit|debit|mortgage|loan|salary|income|debt|balances?|billing|invoices?|payments?|paid|charged?|charges?|refund\w*|deposit\w*|costs?|amount|price|fees?|installments?|tax(?:es)?|USD|EUR|GBP|CAD|ISK)\b|[$€£¥]\s*\d/i;
const DEPOSIT_QUESTION =
  /\b(?:what (?:is|was)|what was charged for|how much (?:is|was)|(?:tell|show) me|verify)\s+(?:what\s+)?(?:the |my |our )?(?:hotel |booking |security )?deposit\b/i;
const DEPOSIT_FACT =
  /^(?:(?:the|a|your|hotel|booking|reservation|security|refundable|required)\s+)*deposit\s*(?:(?:was|is|of|charged|paid)\s+)*[:=–—-]?\s*(?:[$€£]\s*\d[\d,.]*|(?:USD|EUR|GBP|CAD|ISK)\s+\d[\d,.]*|\d[\d,.]*\s+(?:USD|EUR|GBP|CAD|ISK))(?:[.!])?$/i;
const AMOUNT = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?`;
const RESERVATION_TOTAL = new RegExp(
  String.raw`^(?:(?:hotel|booking|reservation)\s+)?total\s*(?:is\s+|:\s*)?(?:[$€£]\s*${AMOUNT}|(?:USD|EUR|GBP|CAD|ISK)\s+${AMOUNT}|${AMOUNT}\s+(?:USD|EUR|GBP|CAD|ISK))(?=$|\s*[;,](?!\d)|\.(?!\d))`,
  'i',
);

export interface VerifiedHotelTotal {
  threadId: string;
  value: string;
}

export function bookingTotalFacts(value: string): string[] {
  const clauses = bookingClauses(value);
  return clauses.flatMap((clause, index) => {
    const match = RESERVATION_TOTAL.exec(clause.trim());
    if (!match) return [];
    // An unlabeled invoice total needs an adjacent booking field. Other sections
    // in the same thread can contain their own amounts.
    if (/^total\b/i.test(match[0])) {
      const previous = projectBookingClause(clauses[index - 1] ?? '');
      if (!bookingStayTime(previous) && !bookingHotelProperty(previous)) return [];
    }
    return [match[0]];
  });
}

const TEXT_FIELDS = new Set([
  'text',
  'subject',
  'snippet',
  'body',
  'summary',
  'description',
  'title',
  'label',
  'detail',
  'name',
  'from',
  'fromName',
  'fromEmail',
  'to',
  'quote',
  'value',
  'content',
  'what',
  'notes',
  'reason',
  'excerpt',
  'message',
  'query',
  'location',
  'sourceLabel',
  'accessibilityLabel',
  'subtitle',
  'lead',
  'locationName',
  'address',
  'display',
  'calendarLabel',
  'error',
  'preview',
  'chunk',
  'note',
  'evidenceQuote',
  'statusEvidence',
]);

export function bookingDisclosure(ownerText: string): { depositRequested: boolean } | undefined {
  if (!bookingMailTitle(ownerText)) return undefined;
  if (!OWNER_BOOKING.test(ownerText) && !NAMED_MAIL_READ.test(ownerText)) return undefined;
  if (
    !/\b(?:what|which|where|when|how|find|look|show|tell|confirm|check|read|verify|summari[sz]e|save|make|create)\b/i.test(
      ownerText,
    )
  )
    return undefined;
  if (
    /\b(?:send|forward|email)\s+(?:it|them|him|her|the details)\b|\b(?:template|examples?|samples?)\b/i.test(
      ownerText,
    )
  )
    return undefined;
  return {
    depositRequested:
      DEPOSIT_QUESTION.test(ownerText) &&
      !/\b(?:exclude|omit|without|ignore|don't|do not|never)\b[^.!?\n]{0,100}\bdeposit\b/i.test(
        ownerText,
      ),
  };
}

/** The explicit source contract owns multi-source, historical and flight reads. */
export function bookingDisclosureForRead(
  text: string,
  intent?: ResolvedReadIntent,
  request?: PersonalReadRequest | null,
) {
  if (intent && intent.kind !== 'none' && intent.kind !== 'personal') return undefined;
  const read = request ?? (intent?.kind === 'personal' ? intent.personal : undefined);
  if (
    read?.sourceReads ||
    read?.conversationQuery ||
    read?.compoundTripDiscovery ||
    read?.upcomingFlightDiscovery ||
    read?.answerFocus === 'flight' ||
    read?.answerFocus === 'trip' ||
    read?.scopeContext?.kind === 'flight' ||
    read?.kind === 'memory' ||
    read?.kind === 'knowledge_graph'
  )
    return undefined;
  return bookingDisclosure(text);
}

export function hotelTotalRequested(text: string, cardRequested = false): boolean {
  return (
    LODGING.test(text) &&
    !/\b(?:omit|exclude|without|do not (?:show|include)|don't (?:show|include))\b[^.!?\n]{0,70}\b(?:total|cost|price|amounts?|financial)\b/i.test(
      text,
    ) &&
    (cardRequested ||
      /\b(?:details? (?:of|about|for|on)|(?:hotel|reservation|booking) details|(?:booking|reservation|hotel) total|total (?:cost|price|for))\b/i.test(
        text,
      ))
  );
}

export function bookingMailTitle(value: string): boolean {
  return BOOKING.test(value) || LODGING.test(value);
}

function withholdBookingClause(clause: string): boolean {
  return (
    HEALTH.test(clause) ||
    INTIMATE.test(clause) ||
    FINANCES.test(clause) ||
    (bookingMailTitle(clause) && BOOKING_CONTEXT.test(clause))
  );
}

export function bookingDepositFacts(value: string): string[] {
  return bookingClauses(value).filter((clause) => DEPOSIT_FACT.test(clause.trim()));
}

function bookingClauses(value: string): string[] {
  return value.split(/(?<=[.!?])(?=[ \t]+\p{Lu})|(?<=;)[ \t]*|\r?\n/gu);
}

export function bookingReference(value: string): boolean {
  return BOOKING_REFERENCE.test(value);
}

export function calendarTextHasBookingIdentity(sourceText: string, identity: string): boolean {
  const escaped = identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(
    sourceText.normalize('NFKC'),
  );
}

function firstLabel(value: string): string {
  return (value.trim().split(/\r?\n|[;,!?]|\s+[–—-]\s+|[.!]\s+/, 1)[0] ?? '')
    .trim()
    .replace(/\.$/, '');
}

/** Display label from already typed booking metadata, with its narrative tail removed. */
export function bookingSourceLabel(value: string): string {
  const label =
    firstLabel(value)
      .split(
        /\s+(?:and\s+(?:I|we|my|our|they|you|your)\b|because\b|due to\b|follows?\b|precedes?\b)/i,
        1,
      )[0]
      ?.trim() ?? '';
  return withholdBookingClause(label) ? '' : label;
}

export function bookingHotelProperty(value: string): string | undefined {
  const property = PROPERTY_SUFFIX.exec(value.trim())?.[0];
  return property && !withholdBookingClause(property) ? property : undefined;
}

export function bookingMailSubject(value: string): string {
  const label = bookingSourceLabel(value);
  const heading = BOOKING_HEADING.exec(label);
  if (!heading) {
    const property = bookingHotelProperty(label);
    const rest = property ? label.slice(property.length).trim() : '';
    if (property && (!rest || /^booking(?:\s+[A-Z0-9][A-Z0-9_-]{2,39})?$/i.test(rest))) {
      return rest ? `${property} booking` : property;
    }
    return bookingLogistics(label);
  }
  const name = label.slice(0, heading.index).trim();
  if (withholdBookingClause(name) || !PROPERTY_NAME.test(name)) return heading[0];
  return [name, heading[0]].filter(Boolean).join(' ');
}

/** A background booking occurrence exposes only a fixed event kind. */
export function bookingOccurrenceLabel(value: string): string {
  const event = EVENT_LABEL.exec(value)?.[0].toLowerCase().replace(' ', '-');
  if (event === 'check-in' || event === 'checkin') return 'Hotel check-in';
  if (event === 'check-out' || event === 'checkout') return 'Hotel check-out';
  if (/\bflight\b/i.test(value)) return 'Flight';
  if (event === 'departure') return 'Booking departure';
  if (event === 'arrival') return 'Booking arrival';
  return 'Booking';
}

function projectBookingClause(clause: string): string {
  const text = clause.trim().replace(/^[-*]\s+/, '');
  const time = TIME_FIELD.exec(text);
  const timeLabel = time ? text.slice(0, time.index).trim() : '';
  if (time && (!timeLabel || PROPERTY_NAME.test(timeLabel))) {
    const end = time.index + time[0].length;
    const punctuation = text.slice(end) === '.' ? '.' : '';
    return [timeLabel, time[0] + punctuation].filter(Boolean).join(' ');
  }

  for (const [field, value] of BOOKING_FIELDS) {
    const label = field.exec(text)?.[0];
    if (!label) continue;
    const fact = value.exec(text.slice(label.length))?.[0];
    return fact ? label + fact : '';
  }

  const property = /^(?:hotel(?: name)?|property|accommodation|location|city)\s*:\s*/i.exec(
    text,
  )?.[0];
  if (property) {
    const name = firstLabel(text.slice(property.length));
    const fact = PROPERTY_SUFFIX.exec(name)?.[0] ?? (PROPERTY_NAME.test(name) ? name : '');
    return fact ? property + fact : '';
  }

  const hotel = bookingHotelProperty(text);
  if (hotel) {
    const rest = text.slice(hotel.length);
    if (rest === '.' || !rest) return text;
    const location = /^,\s+([^.!?;,]+)(?:\.)?$/.exec(rest)?.[1];
    if (location && PROPERTY_NAME.test(location)) return text;
    if (rest.startsWith(',')) return hotel;
  }

  const heading = BOOKING_HEADING.exec(text);
  if (!heading || heading.index + heading[0].length !== text.replace(/\.$/, '').length) return '';
  const prefix = text.slice(0, heading.index).trim();
  return !prefix || PROPERTY_NAME.test(prefix) ? text : '';
}

/** Comparison keys only. Owner-visible values stay verbatim. */
export function bookingStayTime(line: string) {
  const time = TIME_FIELD.exec(line);
  const event = time?.groups?.event?.toLowerCase();
  if (!time || !event?.startsWith('check')) return undefined;
  const { date, datedClock, clock, zone, bound } = time.groups ?? {};
  return {
    kind: event.endsWith('in') ? ('check-in' as const) : ('check-out' as const),
    bound: bound?.toLowerCase() ?? '',
    keys: {
      property: line.slice(0, time.index).trim().toLowerCase(),
      date: date?.toLowerCase().replaceAll(',', '').replace(/\s+/g, ' '),
      clock: bookingClockKey(datedClock ?? clock),
      zone: zone?.trim().toLowerCase(),
    },
  };
}

function bookingClockKey(clock: string | undefined): string | undefined {
  if (!clock) return undefined;
  const value = clock.toLowerCase().replace(/[.\s]/g, '');
  if (value === 'noon') return '720';
  if (value === 'midnight') return '0';
  const parts = /^(\d{1,2})(?::(\d{2}))?([ap]m)?$/.exec(value);
  if (!parts) return undefined;
  const hour = Number(parts[1]);
  const minutes = Number(parts[2] ?? 0);
  const meridiem = parts[3];
  return String((meridiem ? (hour % 12) + (meridiem === 'pm' ? 12 : 0) : hour) * 60 + minutes);
}

function bookingLogistics(value: string): string {
  return bookingClauses(value)
    .map(projectBookingClause)
    .filter((fact) => fact && !withholdBookingClause(fact))
    .join('\n');
}

export function bookingText(value: string): string {
  const clauses = bookingClauses(value);
  const kept = clauses.map((clause) => {
    const projected = projectBookingClause(clause);
    return projected && !withholdBookingClause(projected)
      ? projected
      : withholdBookingClause(clause)
        ? ''
        : clause;
  });
  return kept.every((clause, index) => clause === clauses[index])
    ? value
    : kept.filter(Boolean).join('\n').trim();
}

export function requiresBookingProjection(toolName: string): boolean {
  return /^gmail\.(?:search|read_thread)$/.test(toolName) || toolName === 'tools.read_result';
}

export function bookingEvidence<T extends { toolName: string; result?: unknown }>(row: T): T {
  return { ...row, result: bookingFields(row.result, requiresBookingProjection(row.toolName)) };
}

function bookingFields(
  value: unknown,
  mail = false,
  field?: string,
  total?: VerifiedHotelTotal,
): unknown {
  if (typeof value === 'string') {
    if (field !== undefined && !TEXT_FIELDS.has(field)) return value;
    if (mail) {
      if (field === 'subject') return bookingMailSubject(value);
      if (field === 'fromName') return bookingSourceLabel(value);
      if (field === 'preview' || field === 'chunk') return ''; // Serialized fragments have no field boundaries.
      if (field === 'from' || field === 'to')
        return /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(value)?.[0] ?? '';
      if (field === 'text' || field === 'body' || field === 'snippet' || field === 'quote')
        return bookingLogistics(value);
    }
    return bookingText(value);
  }
  if (Array.isArray(value)) return value.map((item) => bookingFields(item, mail, field, total));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(object).map(([key, item]) => [
      key,
      key === 'value' &&
      total &&
      object.id === 'reservation-total' &&
      object.source === 'gmail.read_thread' &&
      item === total.value
        ? item
        : bookingFields(item, mail, key, total),
    ]),
  );
}

export function bookingModelWindow(window: ModelMessage[], ownerText: string): ModelMessage[] {
  const current = window.findLastIndex((message) => message.role === 'user');
  return window.slice(Math.max(0, current)).map((message, index) => {
    if (current >= 0 && index === 0) return { role: 'user', content: ownerText };
    if (message.role === 'tool') {
      return {
        ...message,
        content: message.content.map((part) =>
          bookingFields(
            part,
            part.type === 'tool-result' && requiresBookingProjection(part.toolName),
          ),
        ) as typeof message.content,
      };
    }
    if (typeof message.content === 'string')
      return { ...message, content: bookingText(message.content) };
    return { ...message, content: bookingFields(message.content) } as ModelMessage;
  });
}

export function isBookingProjectionSafe(value: unknown, total?: VerifiedHotelTotal): boolean {
  return JSON.stringify(bookingFields(value, false, undefined, total)) === JSON.stringify(value);
}
