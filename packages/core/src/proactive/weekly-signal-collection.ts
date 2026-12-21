import {
  type BriefingDelivery,
  commitmentDueMomentKey,
  PULSE_COMMITMENT_HORIZON_HOURS,
  type Records,
  recordWeeklyAuditMisses,
  type ScheduleRecord,
  sameWeeklyAuditAuthority,
  supportedWeeklyAuditPulse,
  WEEKLY_SIGNAL_SLOT_MS,
  type WeeklyAuditAuthority,
  type WeeklyAuditFact,
  type WeeklyAuditReport,
  type WeeklySignalAuditRepository,
  type WeeklySignalCollectionRepository,
  type WeeklySignalEvidence,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import type { BriefingCalendarEvent } from '../workflow/briefing.js';
import type { PulseAuditReadback } from './pulse.js';
import { type WeeklyAuditWindow, weeklyAuditFacts } from './weekly-signal-audit.js';

const LEAD = 45 * 60_000;
const LOOKAHEAD = 2 * 60 * 60_000;
export function weeklyAuditLead(family?: 'commitment' | 'shipment' | 'school' | 'renewal') {
  if (family === 'renewal') return 0;
  if (family === 'school') return 3 * 86_400_000;
  if (family === 'shipment') return 86_400_000;
  return family === 'commitment' ? PULSE_COMMITMENT_HORIZON_HOURS * 3_600_000 : LEAD;
}

function commitmentFact(agentId: string, key: string, startsAt: number): WeeklyAuditFact {
  const digest = weeklyAuditHash(key);
  return {
    key: weeklyAuditHash('commitment-audit-occurrence', agentId, digest),
    revision: digest,
    startsAt,
    eligible: true,
    momentDigests: [digest],
  };
}

type Task = Records['tasks'];

export interface WeeklySignalRuntime {
  collection: WeeklySignalCollectionRepository;
  accountKey: string;
  family?: 'commitment' | 'shipment' | 'school' | 'renewal';
  renewalCollect?(task: Task): Promise<boolean>;
  schoolCollect?(task: Task): Promise<boolean>;
  schoolPhase?(
    task: Task,
    phase: 'morning' | 'evening',
    verdict: 'attempt' | 'quiet',
    attempt: string,
  ): Promise<void>;
  shipmentSource?(agentId: string, day: string, now: Date): Promise<BriefingDelivery[]>;
  now: () => Date;
  pulseSchedule(agentId: string): Promise<ScheduleRecord | null>;
  readSource?(input: {
    authority: WeeklyAuditAuthority;
    from: Date;
    until: Date;
    active: () => Promise<boolean>;
  }): Promise<{ complete: boolean; events: BriefingCalendarEvent[] }>;
}

export function scheduledSlot(task: Task, name: string) {
  const trigger = task.trigger as {
    source?: string;
    payload?: {
      schedule?: string;
      scheduleId?: string;
      occurrenceId?: string;
      weeklyAuditGrantRevision?: string;
    };
  } | null;
  const payload = trigger?.payload;
  const prefix = `schedule:${payload?.scheduleId}:`;
  const id = payload?.occurrenceId;
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    trigger?.source !== 'schedule' ||
    payload?.schedule !== name ||
    id !== task.externalEventId ||
    !id?.startsWith(prefix)
  )
    return null;
  const at = Date.parse(id.slice(prefix.length));
  return Number.isFinite(at)
    ? { id, at, scheduleId: payload.scheduleId, grantRevision: payload.weeklyAuditGrantRevision }
    : null;
}

async function liveAuthority(runtime: WeeklySignalRuntime, task: Task) {
  const authority = await runtime.collection.current(task.agentId);
  return authority?.grant.accountId === runtime.accountKey &&
    authority.grant.family === runtime.family
    ? authority
    : null;
}

export async function collectWeeklySignals(runtime: WeeklySignalRuntime, task: Task) {
  const slot = scheduledSlot(task, weeklyCollectorDefinition(runtime.family).name);
  const authority = slot && (await liveAuthority(runtime, task));
  if (
    !slot ||
    !authority ||
    !task.leaseToken ||
    slot.grantRevision !== authority.grant.revision ||
    slot.at < Date.parse(authority.grant.enrolledAt)
  )
    return false;
  const active = async () =>
    sameWeeklyAuditAuthority(await liveAuthority(runtime, task), authority);
  const from = runtime.now();
  if (
    slot.at > from.getTime() ||
    from.getTime() - slot.at >= WEEKLY_SIGNAL_SLOT_MS ||
    !(await active())
  )
    return false;
  const lease = { taskId: task.id, agentId: task.agentId, leaseToken: task.leaseToken };
  const until = new Date(
    from.getTime() + LOOKAHEAD + (runtime.family ? weeklyAuditLead(runtime.family) : 0),
  );
  const capture =
    runtime.family === 'commitment'
      ? await runtime.collection
          .readCommitments(lease, authority, from, until)
          .then(({ complete, facts }) => ({
            complete,
            facts: facts.map(({ id, dueAt, eligible, snoozedUntil }) => ({
              ...commitmentFact(task.agentId, commitmentDueMomentKey(id, dueAt), dueAt.getTime()),
              eligible,
              ...(snoozedUntil ? { snoozedUntil: snoozedUntil.getTime() } : {}),
            })),
          }))
          .catch(() => ({ complete: false, facts: [] }))
      : await runtime
          .readSource?.({ authority, from, until, active })
          .then(({ complete, events }) => {
            const facts = events.flatMap((event) => weeklyAuditFacts(event, authority) ?? []);
            return { complete: complete && facts.length === events.length, facts };
          })
          .catch(() => ({ complete: false, facts: [] }));
  if (!capture || !(await active())) return false;
  const observed = runtime.now();
  return runtime.collection.append(
    lease,
    authority,
    slot.id,
    {
      kind: runtime.family ? 'commitments' : 'calendar',
      at: observed.getTime(),
      thru: until.getTime(),
      complete: capture.complete && capture.facts.length <= 30,
      facts: capture.facts.slice(0, 30),
    },
    observed,
  );
}

export async function weeklyPulseObserver(runtime: WeeklySignalRuntime, task: Task) {
  const slot = scheduledSlot(task, 'pulse');
  if (!slot || !task.leaseToken) return undefined;
  const authority = await liveAuthority(runtime, task);
  if (!authority || slot.at < Date.parse(authority.grant.enrolledAt)) return undefined;
  const pulse = supportedWeeklyAuditPulse(await runtime.pulseSchedule(task.agentId));
  if (
    !pulse ||
    pulse.pulseScheduleId !== slot.scheduleId ||
    pulse.pulseScheduleId !== authority.grant.pulseScheduleId ||
    pulse.pulseCadence !== authority.grant.pulseCadence
  )
    return undefined;
  return async (attempt: PulseAuditReadback) => {
    if (
      !task.leaseToken ||
      !sameWeeklyAuditAuthority(await liveAuthority(runtime, task), authority)
    )
      return;
    const commitment = runtime.family === 'commitment';
    const preference = commitment
      ? (attempt.commitmentPreference ?? 'unknown')
      : attempt.eventLeadPreference;
    const facts = commitment
      ? (attempt.commitments ?? []).map(({ key, dueAt }) =>
          commitmentFact(task.agentId, key, dueAt),
        )
      : attempt.events.flatMap((event) => {
          const fact = weeklyAuditFacts(event, authority);
          return fact ? [fact] : [];
        });
    const deliveredDigest = attempt.delivery && weeklyAuditHash(attempt.delivery.momentKey);
    const matching = deliveredDigest
      ? facts.filter(({ momentDigests }) => momentDigests.includes(deliveredDigest))
      : [];
    const delivered = matching.length === 1 ? matching[0] : undefined;
    const delivery =
      delivered && attempt.delivery
        ? {
            key: delivered.key,
            revision: delivered.revision,
            momentId: attempt.delivery.momentId,
            messageId: attempt.delivery.messageId,
          }
        : undefined;
    const observed = facts.slice(0, 30);
    const disabled = new Map<string, Pick<WeeklyAuditFact, 'key' | 'revision'>>();
    if (facts.length === observed.length) {
      for (const key of attempt.disabledKeys) {
        const digest = weeklyAuditHash(key);
        const matches = observed.filter(({ momentDigests }) => momentDigests.includes(digest));
        if (matches.length !== 1 || !matches[0]) continue;
        const { key: occurrence, revision } = matches[0];
        disabled.set(occurrence, { key: occurrence, revision });
      }
    }
    const observedThrough = runtime.now();
    const preferenceReceipt = {
      state:
        (preference === 'on' && disabled.size > 0) || (preference === 'off' && delivery)
          ? ('unknown' as const)
          : preference,
      observedThrough: observedThrough.getTime(),
      disabled: [...disabled.values()],
    };
    await runtime.collection.append(
      { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
      authority,
      // Keep every commitment attempt for a slot. An ambiguous retry can
      // never prove a miss, and a later saved card still proves delivery.
      commitment ? `${slot.id}:${task.leaseToken}` : slot.id,
      {
        kind: 'pulse',
        at: attempt.at.getTime(),
        slot: slot.at,
        coverage:
          facts.length <= 30
            ? commitment
              ? (attempt.commitmentCoverage ?? 'unknown')
              : attempt.coverage
            : 'unknown',
        held: attempt.held,
        observed,
        selected: (commitment ? (attempt.commitmentSelected ?? []) : attempt.selected)
          .map((key) => weeklyAuditHash(key))
          .filter((digest) => facts.some(({ momentDigests }) => momentDigests.includes(digest))),
        ...(commitment
          ? { commitmentPreference: preferenceReceipt }
          : { eventLeadPreference: preferenceReceipt }),
        ...(delivery ? { delivery } : {}),
      },
      observedThrough,
    );
  };
}

type Capture = Extract<WeeklySignalEvidence, { kind: 'calendar' | 'commitments' }>;
type Tick = Extract<WeeklySignalEvidence, { kind: 'pulse' }>;

function coverageOf(captures: Capture[], start: number, end: number, lead: number) {
  let through = start;
  let sampled = false;
  for (const capture of captures) {
    if (!capture.complete || capture.thru <= start || capture.at + lead >= end) continue;
    sampled = true;
    if (capture.at + lead <= through) through = Math.max(through, capture.thru);
  }
  return through >= end ? 'complete' : sampled ? 'partial' : 'unavailable';
}

async function noticeTiming(
  store: WeeklySignalAuditRepository,
  agentId: string,
  ticks: Tick[],
  fact: WeeklyAuditFact,
  cutoff: number,
  lead: number,
  family?: 'commitment',
) {
  const links = ticks.flatMap(({ delivery }) =>
    delivery?.key === fact.key && delivery.revision === fact.revision ? [delivery] : [],
  );
  if (!links.length) return null;
  const receipts = await store.receipts(agentId, links.slice(0, 16), family);
  const verified = receipts.filter(
    ({ key, deliveredAt }) =>
      fact.momentDigests.includes(weeklyAuditHash(key)) &&
      deliveredAt.getTime() >= fact.startsAt - lead &&
      deliveredAt.getTime() <= cutoff,
  );
  const beforeDeadline = verified.filter(
    ({ deliveredAt }) => deliveredAt.getTime() < fact.startsAt,
  );
  if (beforeDeadline.length) {
    // Pulse stamps the card at decision time. The post-save observation bounds
    // the write, so a readback at or after the deadline cannot prove timeliness.
    return beforeDeadline.some(({ momentId, messageId, deliveredAt }) => {
      const matches = ticks.filter(
        ({ delivery }) =>
          delivery?.key === fact.key &&
          delivery.revision === fact.revision &&
          delivery.momentId === momentId &&
          delivery.messageId === messageId,
      );
      // Legacy calendar ticks predate post-save observations. Only fall back
      // to the ledger when no matching tick supplies the newer evidence.
      if (
        !family &&
        matches.length &&
        matches.every((tick) => tick.eventLeadPreference === undefined)
      )
        return true;
      return matches.some((tick) => {
        const preference = tickPreference(tick, family);
        return (
          preference &&
          preference.observedThrough >= deliveredAt.getTime() &&
          preference.observedThrough >= tick.at &&
          preference.observedThrough < fact.startsAt
        );
      });
    })
      ? 'delivered'
      : 'unresolved';
  }
  return verified.length ? 'timing' : 'unresolved';
}

function witnessedTicks(
  ticks: Tick[],
  fact: WeeklyAuditFact,
  cadence: number,
  lead: number,
  family?: 'commitment',
) {
  const interval = cadence * 60_000;
  const opens = fact.startsAt - lead;
  const witnessed: Tick[] = [];
  for (let slot = Math.ceil(opens / interval) * interval; slot < fact.startsAt; slot += interval) {
    const sameSlot = ticks.filter(
      (tick) =>
        tick.slot === slot && tick.at >= slot && tick.at < Math.min(fact.startsAt, slot + interval),
    );
    const [tick] = sameSlot;
    const preference = tickPreference(tick, family);
    if (
      sameSlot.length !== 1 ||
      !tick ||
      !preference ||
      !Array.isArray(preference.disabled) ||
      (preference.state !== 'on' && preference.state !== 'off') ||
      !(preference.observedThrough >= tick.at) ||
      preference.observedThrough >= Math.min(fact.startsAt, slot + interval) ||
      (witnessed.length > 0 && preference.state !== tickPreference(witnessed[0], family)?.state)
    )
      return [];
    witnessed.push(tick);
  }
  return witnessed;
}

function tickPreference(tick: Tick | undefined, family?: 'commitment') {
  return family === 'commitment' ? tick?.commitmentPreference : tick?.eventLeadPreference;
}

function tickVerdict(ticks: Tick[], fact: WeeklyAuditFact, commitmentCaptures?: Capture[]) {
  const outcomes: Array<'quiet' | 'snoozed' | 'selection' | 'source-read'> = [];
  const matches = (item: Pick<WeeklyAuditFact, 'key' | 'revision'>) =>
    item.key === fact.key && item.revision === fact.revision;
  for (const tick of ticks) {
    const capture = commitmentCaptures?.findLast((item) => item.at <= tick.at);
    if (commitmentCaptures) {
      const observed = capture?.facts.find(matches);
      if (
        !capture?.complete ||
        tick.at - capture.at >= WEEKLY_SIGNAL_SLOT_MS ||
        !observed?.eligible
      )
        return 'unresolved';
      if (observed.snoozedUntil && observed.snoozedUntil > tick.at) {
        if (observed.snoozedUntil < fact.startsAt) return 'unresolved';
        outcomes.push('snoozed');
        continue;
      }
    }
    const preference = tickPreference(tick, commitmentCaptures ? 'commitment' : undefined);
    if (tick.held) outcomes.push('quiet');
    else if (preference?.state === 'off') {
      const knownHold =
        preference.disabled.some(matches) ||
        (tick.coverage === 'complete' && tick.observed.some(matches));
      if (!knownHold) return 'unresolved';
      outcomes.push('quiet');
    } else if (tick.coverage === 'failed') outcomes.push('source-read');
    else if (
      tick.coverage === 'complete' &&
      tick.observed.some(matches) &&
      !tick.selected.some((digest) => fact.momentDigests.includes(digest))
    )
      outcomes.push('selection');
    else return 'unresolved';
  }
  if (commitmentCaptures) {
    if (outcomes.length && outcomes.every((outcome) => outcome === 'snoozed')) return 'quiet';
    if (outcomes.includes('snoozed')) return 'unresolved';
    // Pacing closes individual slots. Only a uniform witnessed failure in the
    // remaining enabled slots can establish a missed deadline.
    if (
      ticks[0]?.commitmentPreference?.state === 'on' &&
      outcomes.some((item) => item !== 'quiet')
    ) {
      const actionable = outcomes.filter((outcome) => outcome !== 'quiet');
      const stage = actionable[0];
      return stage && stage !== 'snoozed' && actionable.every((item) => item === stage)
        ? stage
        : 'unresolved';
    }
  }
  const first = outcomes[0];
  return first && first !== 'snoozed' && outcomes.every((outcome) => outcome === first)
    ? first
    : 'unresolved';
}

export async function reduceCollectedWeeklySignals(
  store: WeeklySignalAuditRepository,
  agentId: string,
  window: WeeklyAuditWindow,
  report: WeeklyAuditReport,
  evidence: WeeklySignalEvidence[],
  cadence: number,
) {
  const captures = evidence
    .filter(
      (entry): entry is Capture => entry.kind === (report.family ? 'commitments' : 'calendar'),
    )
    .sort((left, right) => left.at - right.at);
  const ticks = evidence.filter((entry): entry is Tick => entry.kind === 'pulse');
  const lead = weeklyAuditLead(report.family);
  report.coverage = coverageOf(captures, window.start.getTime(), window.end.getTime(), lead);
  const facts = new Map<string, Array<{ at: number; fact: WeeklyAuditFact }>>();
  for (const capture of captures) {
    for (const fact of capture.facts) {
      const history = facts.get(fact.key) ?? [];
      history.push({ at: capture.at, fact });
      facts.set(fact.key, history);
    }
  }
  const briefingReceipts =
    report.family === 'commitment'
      ? ((await store.commitmentBriefingReceipts?.(
          agentId,
          new Date(+window.start - lead),
          window.end,
        )) ?? [])
      : [];
  const misses: WeeklyAuditReport['top'] = [];
  for (const history of facts.values()) {
    const first = history.find(
      ({ at, fact }) =>
        fact.eligible &&
        (report.family ? at < fact.startsAt : at <= fact.startsAt - lead) &&
        fact.startsAt >= window.start.getTime() &&
        fact.startsAt < window.end.getTime(),
    );
    if (!first) continue;
    const latest = history.filter(({ at, fact }) => at < fact.startsAt).at(-1);
    if (!latest || !latest.fact.eligible) continue;
    const { fact } = latest;
    if (fact.startsAt < window.start.getTime() || fact.startsAt >= window.end.getTime()) continue;
    report.eligible += 1;
    const capturedInTime = history.some(
      ({ at, fact: prior }) => prior.revision === fact.revision && at <= fact.startsAt - lead,
    );
    const disappeared = captures.some(
      (capture) =>
        capture.complete &&
        capture.at > latest.at &&
        capture.at < fact.startsAt &&
        capture.thru > fact.startsAt &&
        !capture.facts.some((item) => item.key === fact.key),
    );
    let verdict: Awaited<ReturnType<typeof noticeTiming>> | ReturnType<typeof tickVerdict> =
      'unresolved';
    // A commitment first seen inside its lead window is a verified opportunity
    // with incomplete history. An exact saved card can still establish delivery.
    const completeHistory = capturedInTime && !disappeared;
    if (
      briefingReceipts.some(
        ({ digest, at }) =>
          fact.momentDigests.includes(digest) &&
          +at >= fact.startsAt - lead &&
          +at < fact.startsAt &&
          history.some(
            ({ at: seen, fact: prior }) => seen <= +at && prior.revision === fact.revision,
          ),
      )
    ) {
      verdict = 'delivered';
    } else if (completeHistory || report.family) {
      const delivery = await noticeTiming(
        store,
        agentId,
        ticks,
        fact,
        window.cutoff.getTime(),
        lead,
        report.family === 'commitment' ? 'commitment' : undefined,
      );
      if (delivery === 'delivered') verdict = delivery;
      else if (completeHistory) {
        const witnessed = witnessedTicks(
          ticks,
          fact,
          cadence,
          lead,
          report.family === 'commitment' ? 'commitment' : undefined,
        );
        if (delivery === 'timing')
          verdict =
            tickPreference(witnessed[0], report.family === 'commitment' ? 'commitment' : undefined)
              ?.state === 'on'
              ? delivery
              : 'unresolved';
        else if (!delivery)
          verdict = tickVerdict(witnessed, fact, report.family ? captures : undefined);
      }
    }
    if (verdict === 'delivered') report.delivered++;
    else if (verdict === 'quiet') report.quiet++;
    else if (verdict === 'unresolved') report.unresolved++;
    else
      misses.push({
        key: fact.key,
        stage: verdict,
        deadline: new Date(fact.startsAt).toISOString(),
        sourceRef: weeklyAuditHash(report.scopeKey, fact.key, fact.revision),
      });
  }
  recordWeeklyAuditMisses(report, misses);
}
