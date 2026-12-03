import { z } from 'zod';
import { emailProvenanceText } from './email-provenance-text.js';
import type { EmailContentProvenanceSnapshot } from './email-sync.js';

const cadenceSchema = z.enum(['month', 'year']);
const amountMinor = z.number().int().nonnegative().max(999_999_999);
const exactText = z.string().min(1).max(500);
const date = z.iso.date();

export const renewalEvidenceFields = {
  subscriptionReference: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,79}$/iu),
  statementDate: date.nullable(),
  effectiveDate: date.nullable(),
  renewalDate: date.nullable(),
  previousAmountMinor: amountMinor.nullable(),
  newAmountMinor: amountMinor.nullable(),
  amountChangeMinor: z.number().int().nullable(),
  currency: z.literal('USD').nullable(),
  cadence: cadenceSchema.nullable(),
  evidence: z
    .object({
      subscriptionReference: exactText,
      statementDate: exactText.nullable(),
      effectiveDate: exactText.nullable(),
      renewalDate: exactText.nullable(),
      priceChange: exactText.nullable(),
      renewalPrice: exactText.nullable(),
      cadence: exactText.nullable(),
    })
    .strict(),
};

const renewalEvidence = z.object(renewalEvidenceFields).strict();
type RenewalEvidence = z.infer<typeof renewalEvidence>;
type Cadence = z.infer<typeof cadenceSchema>;
type Fact<T> = { value: T; quote: string };

const MONTHS =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const month = '[A-Za-z]{3,9}';
const civilDate = `(\\d{4}-\\d{2}-\\d{2}|${month}\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+${month}\\s+\\d{4})`;
const usd = '(?:USD\\s+|US\\$\\s*)(\\d{1,7}(?:\\.\\d{1,2})?)';
const period = '(annual(?:ly)?|yearly|monthly|per\\s+year|per\\s+month)';
const renewalVerb =
  '(?:renews?(?:\\s+on)?|will\\s+renew(?:\\s+on)?|renewal\\s+date\\s*:|next\\s+renewal\\s*:)';

function statement(expression: string): RegExp {
  return new RegExp(
    `(?:^|(?<=[.!?]\\s))[\\t ]*(${expression}(?:[.!?](?=\\s|$))?)(?=[\\t ]*\\r?$|(?<=[.!?])\\s)`,
    'gimu',
  );
}

const REFERENCE = statement(
  '(?:your\\s+)?subscription\\s+(?:reference|ID)\\s*:?\\s*([a-z0-9][a-z0-9_-]{2,79})',
);
const STATEMENT = statement(`(?:statement\\s+date\\s*:|statement\\s+dated)\\s*${civilDate}`);
const EFFECTIVE = statement(
  `(?:effective\\s+date\\s*:|(?:the\\s+)?new\\s+price\\s+(?:takes\\s+effect|is\\s+effective)(?:\\s+on)?)\\s*${civilDate}`,
);
const RENEWAL = statement(
  `(?:(?:your\\s+)?(?:${period}\\s+)?subscription\\s+)?${renewalVerb}\\s*${civilDate}`,
);
const PRICE_CHANGE = statement(
  `(?:your\\s+|the\\s+)?(?:${period}\\s+)?(?:renewal\\s+)?price\\s+(?:changes?|will\\s+(?:change|increase|decrease)|is\\s+changing|goes)\\s+from\\s+${usd}\\s+to\\s+${usd}(?:\\s+${period})?`,
);
const RENEWAL_PRICE = statement(
  `(?:your\\s+)?(?:${period}\\s+)?renewal\\s+(?:price|rate)\\s*(?::|is)\\s*${usd}(?:\\s+${period})?`,
);

function parseDate(value: string | undefined): string | null {
  if (!value) return null;
  if (date.safeParse(value).success) return value;
  const monthFirst = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/u.exec(value);
  const dayFirst = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/u.exec(value);
  const name = (monthFirst?.[1] ?? dayFirst?.[2])?.toLowerCase();
  const day = monthFirst?.[2] ?? dayFirst?.[1];
  const year = monthFirst?.[3] ?? dayFirst?.[3];
  if (!name || !day || !year) return null;
  const index = MONTHS.findIndex((m) =>
    [m.toLowerCase(), m.slice(0, 3).toLowerCase()].includes(name),
  );
  if (index < 0) return null;
  const result = `${year}-${String(index + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
  return date.safeParse(result).success ? result : null;
}

function cadence(value: string | undefined): Cadence | null {
  if (!value) return null;
  return /month/iu.test(value) ? 'month' : 'year';
}

function cents(value: string): number {
  const [whole = '0', fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

/** Undefined is absent; null is contradictory or unusable. */
function fact<T>(
  texts: string[],
  pattern: RegExp,
  interpret: (match: RegExpMatchArray) => T | null,
): Fact<T> | undefined | null {
  let result: Fact<T> | undefined;
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const quote = match[1];
      const value = interpret(match);
      if (!quote || quote.length > 500 || value === null) return null;
      if (result && JSON.stringify(result.value) !== JSON.stringify(value)) return null;
      result ??= { value, quote };
    }
  }
  return result;
}

export function extractRenewalEvidence(
  text: string,
  provenance: EmailContentProvenanceSnapshot,
): RenewalEvidence | null {
  if (provenance.storedLength !== provenance.sourceLength) return null;
  const verified = emailProvenanceText(provenance, text);
  if (!verified || verified.unknown) return null;
  const body = text.length === provenance.storedLength ? text : text.slice(provenance.prefixLength);
  const texts = provenance.spans
    .filter(({ author }) => author === 'sender')
    .map(({ start, end }) => body.slice(start, end));

  const reference = fact(texts, REFERENCE, ([, , ref]) => ref ?? null);
  const renewal = fact(texts, RENEWAL, ([, , term, day]) => {
    const renewalDate = parseDate(day);
    return renewalDate ? { renewalDate, cadence: cadence(term) } : null;
  });
  if (!reference || renewal === null) return null;

  const statementDate = fact(texts, STATEMENT, ([, , day]) => parseDate(day));
  const effectiveDate = fact(texts, EFFECTIVE, ([, , day]) => parseDate(day));
  const change = fact(texts, PRICE_CHANGE, ([, , before, prior, next, after]) => {
    const rate = cadence(before) ?? cadence(after);
    if (!prior || !next || (before && after && cadence(before) !== cadence(after))) return null;
    return { prior: cents(prior), next: cents(next), rate };
  });
  const price = fact(texts, RENEWAL_PRICE, ([, , before, amount, after]) => {
    if (!amount || (before && after && cadence(before) !== cadence(after))) return null;
    return { next: cents(amount), rate: cadence(before) ?? cadence(after) };
  });
  if (statementDate === null || effectiveDate === null || change === null || price === null)
    return null;

  // A next price alone cannot establish that a price changed.
  if (!renewal && (!change || change.value.prior === change.value.next)) return null;
  const renewalDate = renewal?.value.renewalDate ?? null;
  const renewalCadence = renewal?.value.cadence ?? null;
  const rates = [renewalCadence, change?.value.rate, price?.value.rate].filter(Boolean);
  const rate = renewalCadence ?? change?.value.rate ?? price?.value.rate ?? null;
  if (
    rates.some((item) => item !== rate) ||
    (change && price && change.value.next !== price.value.next) ||
    (renewalDate && statementDate && statementDate.value > renewalDate) ||
    (effectiveDate &&
      ((renewalDate && effectiveDate.value > renewalDate) ||
        (statementDate && effectiveDate.value < statementDate.value)))
  )
    return null;

  const previousAmountMinor = change?.value.prior ?? null;
  const newAmountMinor = change?.value.next ?? price?.value.next ?? null;
  return {
    subscriptionReference: reference.value,
    statementDate: statementDate?.value ?? null,
    effectiveDate: effectiveDate?.value ?? null,
    renewalDate,
    previousAmountMinor,
    newAmountMinor,
    amountChangeMinor: change?.value.rate ? change.value.next - change.value.prior : null,
    currency: newAmountMinor === null ? null : 'USD',
    cadence: rate,
    evidence: {
      subscriptionReference: reference.quote,
      statementDate: statementDate?.quote ?? null,
      effectiveDate: effectiveDate?.quote ?? null,
      renewalDate: renewal?.quote ?? null,
      priceChange: change?.quote ?? null,
      renewalPrice: price?.quote ?? null,
      cadence: renewalCadence
        ? (renewal?.quote ?? null)
        : change?.value.rate
          ? change.quote
          : price?.value.rate
            ? price.quote
            : null,
    },
  };
}
