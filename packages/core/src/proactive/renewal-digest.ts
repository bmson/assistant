import {
  ownerLocalDay,
  type PulseNoticeOutcome,
  type PulseRenewalCheck,
  type PulseRenewalFence,
  type PulseRepository,
  type RenewalDigestItem,
  type RenewalFact,
  renewalDigestMomentKey,
  renewalFact,
  renewalFactRevision,
  type SignalRepository,
  type SubscriptionPriceChange,
  scoreEligibleMoment,
  weeklyRenewalMomentKey,
} from '@assistant/persistence';

const DAY_MS = 86_400_000;

type Owner = { agentId: string; timeZone: string };
type RenewalQuery = { agentId: string; kind: 'renewal'; from: Date; to: Date; asOf: Date };

export interface RenewalDigestReads {
  signals: { list(query: RenewalQuery): ReturnType<SignalRepository['list']> };
  mayReadMail(agentId: string): Promise<boolean>;
  /** Resolve C2's canonical email source reference within this owner and granted mail scope. */
  source(
    agentId: string,
    id: string,
  ): Promise<{ agentId: string; id: string; issuer: string; providerMessageId: string } | null>;
}

function cycle(
  issuer: string,
  subscription: string,
  renewalDate: string | null,
  effectiveDate: string | null = null,
): string {
  return JSON.stringify([issuer.toLowerCase(), subscription, renewalDate, effectiveDate]);
}

function priceChangeOf(fact: RenewalFact): SubscriptionPriceChange | null {
  const { effectiveDate, previousAmountMinor, newAmountMinor, currency, cadence } = fact;
  if (
    previousAmountMinor == null ||
    newAmountMinor == null ||
    previousAmountMinor === newAmountMinor ||
    !currency
  )
    return null;
  return {
    effectiveDate: effectiveDate ?? null,
    previousAmountMinor,
    newAmountMinor,
    currency,
    cadence: cadence ?? null,
  };
}

async function currentFacts(
  reads: RenewalDigestReads,
  owner: Owner,
  now: Date,
  onlyCycles?: ReadonlySet<string>,
  onlyDate?: string,
) {
  const groups = new Map<string, Map<string, RenewalFact>>();
  const today = ownerLocalDay(owner.timeZone, now);
  const dateKey = (day: string) => `${day}T00:00:00.000Z`;
  const midnight = new Date(dateKey(today)).getTime();
  const oldestReceiptDay = new Date(midnight - 31 * DAY_MS).toISOString().slice(0, 10);
  // One indexed read spans receipt instants and the existing forward window for civil renewal dates.
  // The extra UTC day covers local receipt dates in timezones east of UTC.
  const to = new Date(midnight + 31 * DAY_MS);
  const exactDay = onlyDate === undefined ? undefined : new Date(dateKey(onlyDate));
  const rows = await reads.signals.list({
    agentId: owner.agentId,
    kind: 'renewal',
    from: exactDay ?? new Date(midnight - 32 * DAY_MS),
    to: exactDay ? new Date(+exactDay + DAY_MS) : to,
    asOf: now,
  });
  for (const row of rows) {
    if (row.kind !== 'renewal') continue;
    const parsed = renewalFact.safeParse(row);
    if (!parsed.success) continue;
    const fact = parsed.data;
    if (
      fact.agentId !== owner.agentId ||
      fact.validFrom > now.toISOString() ||
      fact.validTo !== null ||
      fact.supersededBy !== null ||
      (onlyDate !== undefined && fact.renewalDate !== onlyDate)
    )
      continue;
    const priceChange = fact.renewalDate === null ? priceChangeOf(fact) : null;
    if (fact.renewalDate === null) {
      if (
        !priceChange ||
        fact.at !== fact.validFrom ||
        ownerLocalDay(owner.timeZone, new Date(fact.at)) < oldestReceiptDay
      )
        continue;
    } else if (
      fact.at !== dateKey(fact.renewalDate) ||
      fact.renewalDate < today ||
      fact.at >= to.toISOString()
    )
      continue;

    const key = cycle(
      fact.issuer,
      fact.subscriptionReference,
      fact.renewalDate,
      priceChange?.effectiveDate,
    );
    if (onlyCycles && !onlyCycles.has(key)) continue;
    // A projected price is historical evidence. A withdrawn source cannot
    // create an ambiguity or displace a surviving canonical duplicate.
    if (priceChange && !(await resolveFence(reads, fact))) continue;
    const group = groups.get(key) ?? new Map();
    // Keep the earliest readable source when the issuer repeats identical price terms.
    // Conflicting readable terms for one effective date remain ambiguous.
    const terms = priceChange ? JSON.stringify(priceChange) : renewalFactRevision(fact);
    if (!group.has(terms)) group.set(terms, fact);
    groups.set(key, group);
  }
  return groups;
}

async function resolveFence(reads: RenewalDigestReads, fact: RenewalFact) {
  const id = fact.sourceRefs[0].id;
  const source = await reads.source(fact.agentId, id);
  if (
    !source ||
    source.agentId !== fact.agentId ||
    source.id !== id ||
    source.issuer !== fact.issuer ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(source.providerMessageId)
  )
    return null;
  const sourceFence = {
    issuer: fact.issuer,
    subscriptionReference: fact.subscriptionReference,
    signalId: fact.id,
    sourceId: id,
    providerMessageId: source.providerMessageId,
    revision: renewalFactRevision(fact),
  };
  if (fact.renewalDate !== null) return { ...sourceFence, renewalDate: fact.renewalDate };
  const priceChange = priceChangeOf(fact);
  return priceChange ? { ...sourceFence, renewalDate: null, priceChange } : null;
}

/** The database adapter must supply reads from inside the notice admission transaction. */
export async function recheckRenewals(
  reads: RenewalDigestReads,
  owner: Owner,
  fences: readonly PulseRenewalFence[],
  now: Date,
): Promise<PulseRenewalCheck> {
  if (!(await reads.mayReadMail(owner.agentId))) return { status: 'permission-revoked' };
  const keys = fences.map((fence) =>
    cycle(
      fence.issuer,
      fence.subscriptionReference,
      fence.renewalDate,
      fence.renewalDate === null ? fence.priceChange.effectiveDate : null,
    ),
  );
  const groups = await currentFacts(reads, owner, now, new Set(keys));
  const current: boolean[] = [];
  for (const [index, fence] of fences.entries()) {
    const group = groups.get(keys[index] ?? '');
    const [fact] = group?.values() ?? [];
    const resolved =
      group?.size === 1 && fact && renewalFactRevision(fact) === fence.revision
        ? await resolveFence(reads, fact)
        : null;
    current.push(
      resolved?.signalId === fence.signalId &&
        resolved.sourceId === fence.sourceId &&
        resolved.providerMessageId === fence.providerMessageId,
    );
  }
  return { status: 'checked', current };
}

/** Reuse the monthly producer's exact dated source rules, without using monthly delivery history. */
export async function readWeeklyRenewals(reads: RenewalDigestReads, owner: Owner, now: Date) {
  if (!(await reads.mayReadMail(owner.agentId))) return [];
  const day = ownerLocalDay(owner.timeZone, now);
  const renewalDate = new Date(Date.parse(`${day}T00:00:00Z`) + 3 * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const groups = await currentFacts(reads, owner, now, undefined, renewalDate);
  const items = [];
  for (const group of groups.values()) {
    const [fact] = group.values();
    if (group.size !== 1 || !fact || fact.renewalDate !== renewalDate) continue;
    const fence = await resolveFence(reads, fact);
    if (!fence || fence.renewalDate === null) continue;
    // Every candidate is on the same T−3 day and has a current source.
    // Prioritize only a comparable, explicit increase taking effect that day.
    // The publishing transaction removes already delivered cycles before its cap.
    const increase = fact.effectiveDate === renewalDate && (fact.amountChangeMinor ?? 0) > 0;
    const score = scoreEligibleMoment('renewal', {
      ...(increase && { consequence: 3 as const }),
      urgency: 1,
      confidence: 1,
      novelty: 1,
      preference: 1,
    });
    items.push({
      score,
      key: weeklyRenewalMomentKey(owner.agentId, fence),
      title: `${fact.issuer} · ${fact.subscriptionReference}`,
      detail: `Renews on ${renewalDate}, in three days.`,
      source: { href: `https://mail.google.com/mail/u/0/#all/${fence.providerMessageId}` },
      day,
      fence,
    });
  }
  return items
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .map(({ score: _score, ...item }) => item);
}

function inline(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\*`_{}[\]()<>#!|~]/g, '\\$&');
}

function renderRenewal(fact: RenewalFact, fence: PulseRenewalFence) {
  const date = (day: string) =>
    new Intl.DateTimeFormat('en-US', {
      dateStyle: 'long',
      timeZone: 'UTC',
    }).format(new Date(`${day}T00:00:00.000Z`));
  const urgencyLabel = fact.renewalDate === null ? 'Price change' : 'Upcoming renewal';
  const description = (issuer: string, reference: string) =>
    fact.renewalDate === null
      ? `${issuer} says ${reference} has a price change.`
      : `${issuer} says ${reference} renews on ${date(fact.renewalDate)}.`;
  const details: string[] = [];
  if (fact.currency && fact.newAmountMinor != null) {
    const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: fact.currency });
    const digits = currency.resolvedOptions().maximumFractionDigits ?? 2;
    const unit = fact.cadence ? ` per ${fact.cadence}` : '';
    const money = (minor: number) => `${currency.format(minor / 10 ** digits)} ${fact.currency}`;
    details.push(
      fact.previousAmountMinor == null
        ? `Stated renewal price: ${money(fact.newAmountMinor)}${unit}`
        : `Stated price change: ${money(fact.previousAmountMinor)} to ${money(fact.newAmountMinor)}${unit}`,
    );
  }
  if (fact.renewalDate === null) {
    details.push(
      fact.effectiveDate
        ? `Effective on ${date(fact.effectiveDate)}.`
        : 'Effective date not stated.',
    );
  }
  const emailLabel = fact.renewalDate === null ? 'Open price change email' : 'Open renewal email';
  return {
    text: [
      `**${urgencyLabel}**`,
      description(inline(fact.issuer), inline(fact.subscriptionReference)),
      ...details,
      `[${emailLabel}](https://mail.google.com/mail/u/0/#all/${fence.providerMessageId})`,
    ].join('\n\n'),
    card: {
      title: `${fact.issuer} · ${fact.subscriptionReference}`,
      urgencyLabel,
      summary: [description(fact.issuer, fact.subscriptionReference), ...details].join(' '),
    },
  };
}

type RenewalOutcome = PulseNoticeOutcome | { status: 'missing-source' | 'conflicting-facts' };
type RenewalDigestResult =
  | { status: 'permission-revoked' }
  | { status: 'processed'; outcomes: RenewalOutcome[] };

/** Invoked by the monthly digest. This producer has no external notifier or tool registry. */
export async function runRenewalDigest(
  reads: RenewalDigestReads,
  admission: Pick<PulseRepository, 'observationFence' | 'admitNotice'>,
  owner: Owner & { taskId?: string },
  now: Date,
): Promise<RenewalDigestResult> {
  const observationFence = await admission.observationFence(owner.agentId);
  if (!(await reads.mayReadMail(owner.agentId))) return { status: 'permission-revoked' };
  const groups = await currentFacts(reads, owner, now);
  const outcomes: RenewalOutcome[] = [];
  const renewalDigest: RenewalDigestItem[] = [];
  for (const group of groups.values()) {
    const [fact] = group.values();
    if (group.size !== 1 || !fact) {
      outcomes.push({ status: 'conflicting-facts' });
      continue;
    }
    const fence = await resolveFence(reads, fact);
    if (!fence) {
      outcomes.push({ status: 'missing-source' });
      continue;
    }
    renewalDigest.push({ fence, ...renderRenewal(fact, fence) });
  }
  if (renewalDigest.length)
    outcomes.push(
      await admission.admitNotice({
        agentId: owner.agentId,
        taskId: owner.taskId,
        now,
        observationFence,
        pacing: {
          dailyCap: 6,
          gapSince: new Date(now.getTime() - DAY_MS / 24),
          windowSince: new Date(now.getTime() - DAY_MS),
        },
        moment: {
          kind: 'renewal',
          key: renewalDigestMomentKey(owner.timeZone, now),
          summary: 'Monthly renewals',
        },
        notice: { text: '**Monthly renewals**', extraParts: [] },
        renewalDigest,
      }),
    );
  return { status: 'processed', outcomes };
}
