import {
  type Records,
  type ScheduleRecord,
  sameWeeklyAuditAuthority,
  supportedWeeklyAuditPulse,
  WEEKLY_SIGNAL_COLLECTOR,
  WEEKLY_SIGNAL_SLOT_MS,
  type WeeklyAuditAuthority,
  type WeeklyAuditFact,
  type WeeklyAuditReport,
  type WeeklySignalAuditRepository,
  type WeeklySignalCollectionRepository,
  type WeeklySignalEvidence,
  weeklyAuditHash,
} from '@assistant/persistence';
import type { BriefingCalendarEvent } from '../workflow/briefing.js';
import type { PulseAuditReadback } from './pulse.js';
import { type WeeklyAuditWindow, weeklyAuditFacts } from './weekly-signal-audit.js';

const LEAD = 45 * 60_000;
const LOOKAHEAD = 2 * 60 * 60_000;
type Task = Records['tasks'];

export interface WeeklySignalRuntime {
  collection: WeeklySignalCollectionRepository;
  accountKey: string;
  now: () => Date;
  pulseSchedule(agentId: string): Promise<ScheduleRecord | null>;
  readSource(input: {
    authority: WeeklyAuditAuthority;
    from: Date;
    until: Date;
    active: () => Promise<boolean>;
  }): Promise<{ complete: boolean; events: BriefingCalendarEvent[] }>;
}

function scheduledSlot(task: Task, name: string) {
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
  return authority?.grant.accountId === runtime.accountKey ? authority : null;
}

export async function collectWeeklySignals(runtime: WeeklySignalRuntime, task: Task) {
  const slot = scheduledSlot(task, WEEKLY_SIGNAL_COLLECTOR.name);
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
  const until = new Date(from.getTime() + LOOKAHEAD);
  const result = await runtime
    .readSource({ authority, from, until, active })
    .catch(() => ({ complete: false, events: [] }));
  if (!(await active())) return false;
  const observed = runtime.now();
  const facts = result.events.flatMap((event) => {
    const fact = weeklyAuditFacts(event, authority);
    return fact ? [fact] : [];
  });
  return runtime.collection.append(
    { taskId: task.id, agentId: task.agentId, leaseToken: task.leaseToken },
    authority,
    slot.id,
    {
      kind: 'calendar',
      at: observed.getTime(),
      thru: until.getTime(),
      complete: result.complete && facts.length === result.events.length && facts.length <= 30,
      facts: facts.slice(0, 30),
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
    const facts = attempt.events.flatMap((event) => {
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
    await runtime.collection.append(
      { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
      authority,
      slot.id,
      {
        kind: 'pulse',
        at: attempt.at.getTime(),
        slot: slot.at,
        coverage: facts.length <= 30 ? attempt.coverage : 'unknown',
        held: attempt.held,
        observed,
        selected: attempt.selected
          .map((key) => weeklyAuditHash(key))
          .filter((digest) => facts.some(({ momentDigests }) => momentDigests.includes(digest))),
        eventLeadPreference: {
          state:
            (attempt.eventLeadPreference === 'on' && disabled.size > 0) ||
            (attempt.eventLeadPreference === 'off' && delivery)
              ? 'unknown'
              : attempt.eventLeadPreference,
          observedThrough: observedThrough.getTime(),
          disabled: [...disabled.values()],
        },
        ...(delivery ? { delivery } : {}),
      },
      observedThrough,
    );
  };
}

type Capture = Extract<WeeklySignalEvidence, { kind: 'calendar' }>;
type Tick = Extract<WeeklySignalEvidence, { kind: 'pulse' }>;

function coverageOf(captures: Capture[], start: number, end: number) {
  let through = start;
  let sampled = false;
  for (const capture of captures) {
    if (!capture.complete || capture.thru <= start || capture.at + LEAD >= end) continue;
    sampled = true;
    if (capture.at + LEAD <= through) through = Math.max(through, capture.thru);
  }
  return through >= end ? 'complete' : sampled ? 'partial' : 'unavailable';
}

async function noticeTiming(
  store: WeeklySignalAuditRepository,
  agentId: string,
  ticks: Tick[],
  fact: WeeklyAuditFact,
  cutoff: number,
) {
  const links = ticks.flatMap(({ delivery }) =>
    delivery?.key === fact.key && delivery.revision === fact.revision ? [delivery] : [],
  );
  if (!links.length) return null;
  const receipts = await store.receipts(agentId, links.slice(0, 16));
  const verified = receipts.filter(
    ({ key, deliveredAt }) =>
      fact.momentDigests.includes(weeklyAuditHash(key)) &&
      deliveredAt.getTime() >= fact.startsAt - LEAD &&
      deliveredAt.getTime() <= cutoff,
  );
  if (verified.some(({ deliveredAt }) => deliveredAt.getTime() < fact.startsAt)) return 'delivered';
  return verified.length ? 'timing' : 'unresolved';
}

function witnessedTicks(ticks: Tick[], fact: WeeklyAuditFact, cadence: number) {
  const interval = cadence * 60_000;
  const opens = fact.startsAt - LEAD;
  const witnessed: Tick[] = [];
  for (let slot = Math.ceil(opens / interval) * interval; slot < fact.startsAt; slot += interval) {
    const sameSlot = ticks.filter(
      (tick) =>
        tick.slot === slot && tick.at >= slot && tick.at < Math.min(fact.startsAt, slot + interval),
    );
    const [tick] = sameSlot;
    const preference = tick?.eventLeadPreference;
    if (
      sameSlot.length !== 1 ||
      !tick ||
      !preference ||
      !Array.isArray(preference.disabled) ||
      (preference.state !== 'on' && preference.state !== 'off') ||
      !(preference.observedThrough >= tick.at) ||
      preference.observedThrough >= Math.min(fact.startsAt, slot + interval) ||
      (witnessed.length > 0 && preference.state !== witnessed[0]?.eventLeadPreference?.state)
    )
      return [];
    witnessed.push(tick);
  }
  return witnessed;
}

function tickVerdict(ticks: Tick[], fact: WeeklyAuditFact) {
  const outcomes = [];
  const matches = (item: Pick<WeeklyAuditFact, 'key' | 'revision'>) =>
    item.key === fact.key && item.revision === fact.revision;
  for (const tick of ticks) {
    if (tick.held) outcomes.push('quiet');
    else if (tick.eventLeadPreference?.state === 'off') {
      const knownHold =
        tick.eventLeadPreference.disabled.some(matches) ||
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
  const first = outcomes[0] as 'selection' | 'source-read' | 'quiet' | undefined;
  return first && outcomes.every((outcome) => outcome === first) ? first : 'unresolved';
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
    .filter((entry): entry is Capture => entry.kind === 'calendar')
    .sort((left, right) => left.at - right.at);
  const ticks = evidence.filter((entry): entry is Tick => entry.kind === 'pulse');
  report.coverage = coverageOf(captures, window.start.getTime(), window.end.getTime());
  const facts = new Map<string, Array<{ at: number; fact: WeeklyAuditFact }>>();
  for (const capture of captures) {
    for (const fact of capture.facts) {
      const history = facts.get(fact.key) ?? [];
      history.push({ at: capture.at, fact });
      facts.set(fact.key, history);
    }
  }
  const misses: WeeklyAuditReport['top'] = [];
  for (const history of facts.values()) {
    const first = history.find(
      ({ at, fact }) =>
        fact.eligible &&
        at <= fact.startsAt - LEAD &&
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
      ({ at, fact: prior }) => prior.revision === fact.revision && at <= fact.startsAt - LEAD,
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
    if (capturedInTime && !disappeared) {
      const delivery = await noticeTiming(store, agentId, ticks, fact, window.cutoff.getTime());
      if (delivery === 'delivered') verdict = delivery;
      else {
        const witnessed = witnessedTicks(ticks, fact, cadence);
        if (delivery === 'timing')
          verdict = witnessed[0]?.eventLeadPreference?.state === 'on' ? delivery : 'unresolved';
        else if (!delivery) verdict = tickVerdict(witnessed, fact);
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
  misses.sort(
    (left, right) =>
      left.deadline.localeCompare(right.deadline) || left.key.localeCompare(right.key),
  );
  report.misses = misses.length;
  report.top = misses.slice(0, 5);
}
