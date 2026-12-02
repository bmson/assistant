import { createHash } from 'node:crypto';
import {
  ownerLocalDay,
  type PulseNoticeOutcome,
  type PulseRenewalCheck,
  type PulseRenewalFence,
  type PulseRepository,
  renewalDigestMomentKey,
  type SignalRepository,
} from '@assistant/persistence';
import { z } from 'zod';

const DAY_MS = 86_400_000;
const renewalFact = z.object({
  kind: z.literal('renewal'),
  id: z.string().min(1).max(256),
  agentId: z.string(),
  issuer: z.string().trim().min(1).max(320),
  subscriptionReference: z.string().trim().min(1).max(256),
  renewalDate: z.iso.date(),
  sourceRefs: z.tuple([z.object({ kind: z.literal('email'), id: z.string().min(1).max(256) })]),
  at: z.iso.datetime({ precision: 3 }),
  validFrom: z.iso.datetime({ precision: 3 }),
  validTo: z.iso.datetime({ precision: 3 }).nullable(),
  supersededBy: z.string().nullable(),
  statementDate: z.iso.date().nullish(),
  effectiveDate: z.iso.date().nullish(),
  previousAmountMinor: z.number().int().nonnegative().nullish(),
  newAmountMinor: z.number().int().nonnegative().nullish(),
  amountChangeMinor: z.number().int().nullish(),
  cadence: z.enum(['month', 'year']).nullish(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
});
type RenewalFact = z.infer<typeof renewalFact>;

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

function queryFor(owner: Owner, now: Date): RenewalQuery {
  const from = new Date(`${ownerLocalDay(owner.timeZone, now)}T00:00:00.000Z`);
  return {
    agentId: owner.agentId,
    kind: 'renewal',
    from,
    // Include today and the following 30 civil dates. These are date keys, not event instants.
    to: new Date(from.getTime() + 31 * DAY_MS),
    asOf: now,
  };
}

function cycle(fact: RenewalFact): string {
  return JSON.stringify([fact.issuer.toLowerCase(), fact.subscriptionReference, fact.renewalDate]);
}

async function currentFacts(reads: RenewalDigestReads, query: RenewalQuery) {
  const groups = new Map<string, Map<string, RenewalFact>>();
  const now = query.asOf.toISOString();
  const from = query.from.toISOString();
  const to = query.to.toISOString();
  for (const row of await reads.signals.list(query)) {
    if (row.kind !== 'renewal') continue;
    const parsed = renewalFact.safeParse(row);
    if (!parsed.success) continue;
    const fact = parsed.data;
    if (
      fact.agentId !== query.agentId ||
      fact.at !== `${fact.renewalDate}T00:00:00.000Z` ||
      fact.at < from ||
      fact.at >= to ||
      fact.validFrom > now ||
      fact.validTo !== null ||
      fact.supersededBy !== null
    )
      continue;
    const key = cycle(fact);
    const group = groups.get(key) ?? new Map();
    group.set(revisionOf(fact), fact);
    groups.set(key, group);
  }
  return groups;
}

function revisionOf(fact: RenewalFact): string {
  // Zod projected the compared fields in schema order. Database JSON field order is irrelevant.
  return createHash('sha256').update(JSON.stringify(fact)).digest('hex');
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
  return {
    issuer: fact.issuer,
    subscriptionReference: fact.subscriptionReference,
    renewalDate: fact.renewalDate,
    signalId: fact.id,
    sourceId: id,
    providerMessageId: source.providerMessageId,
    revision: revisionOf(fact),
  } satisfies PulseRenewalFence;
}

/** The database adapter must supply reads from inside the notice admission transaction. */
export async function recheckRenewals(
  reads: RenewalDigestReads,
  owner: Owner,
  fences: readonly PulseRenewalFence[],
  now: Date,
): Promise<PulseRenewalCheck> {
  if (!(await reads.mayReadMail(owner.agentId))) return { status: 'permission-revoked' };
  const groups = await currentFacts(reads, queryFor(owner, now));
  const current: boolean[] = [];
  for (const fence of fences) {
    const group = groups.get(
      JSON.stringify([fence.issuer.toLowerCase(), fence.subscriptionReference, fence.renewalDate]),
    );
    const fact = group?.get(fence.revision);
    const resolved = group?.size === 1 && fact ? await resolveFence(reads, fact) : null;
    current.push(
      resolved?.signalId === fence.signalId &&
        resolved.sourceId === fence.sourceId &&
        resolved.providerMessageId === fence.providerMessageId,
    );
  }
  return { status: 'checked', current };
}

function inline(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\*`_{}[\]()<>#!|~]/g, '\\$&');
}

function renderRenewal(fact: RenewalFact, fence: PulseRenewalFence): string {
  const date = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(fact.at));
  const lines = [
    '**Upcoming renewal**',
    `${inline(fact.issuer)} says ${inline(fact.subscriptionReference)} renews on ${date}.`,
  ];
  if (fact.currency && fact.newAmountMinor != null) {
    const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: fact.currency });
    const digits = currency.resolvedOptions().maximumFractionDigits ?? 2;
    const unit = fact.cadence ? ` per ${fact.cadence}` : '';
    const money = (minor: number) => `${currency.format(minor / 10 ** digits)} ${fact.currency}`;
    lines.push(
      fact.previousAmountMinor == null
        ? `Stated renewal price: ${money(fact.newAmountMinor)}${unit}`
        : `Stated price change: ${money(fact.previousAmountMinor)} to ${money(fact.newAmountMinor)}${unit}`,
    );
  }
  lines.push(
    `[Open renewal email](https://mail.google.com/mail/u/0/#all/${fence.providerMessageId})`,
  );
  return lines.join('\n\n');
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
  const groups = await currentFacts(reads, queryFor(owner, now));
  const outcomes: RenewalOutcome[] = [];
  const renewalDigest: { fence: PulseRenewalFence; text: string }[] = [];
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
    renewalDigest.push({ fence, text: renderRenewal(fact, fence) });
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
