import {
  type BriefingDelivery,
  DAILY_BRIEFING,
  deliveryMorning,
  ownerLocalDay,
  type Records,
  recordWeeklyAuditMisses,
  sameWeeklyAuditAuthority,
  WEEKLY_SIGNAL_SLOT_MS,
  type WeeklyAuditReport,
  type WeeklyShipmentFact,
  type WeeklySignalAuditRepository,
  type WeeklySignalEvidence,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import { nextRun } from '../workflow/schedule-time.js';
import type { WeeklyAuditWindow } from './weekly-signal-audit.js';
import { scheduledSlot, type WeeklySignalRuntime } from './weekly-signal-collection.js';

const DAY = 86_400_000;
const shiftedDay = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

function civilHour(day: string, timeZone: string, hour: 4 | 12) {
  const cron = `0 ${hour} * * *`;
  let next = nextRun(cron, timeZone, new Date(Date.parse(`${day}T00:00:00Z`) - DAY));
  while (ownerLocalDay(timeZone, next) < day) next = nextRun(cron, timeZone, next);
  return next;
}

type Decision = Extract<WeeklySignalEvidence, { kind: 'shipment-decision' }>;
export type ShipmentAuditObserver = (
  verdict: Decision['verdict'],
  items: readonly BriefingDelivery[],
  at: Date,
) => Promise<void>;

function facts(items: readonly BriefingDelivery[], agentId: string): WeeklyShipmentFact[] {
  if (items.length > 30) return [];
  return items.flatMap((item) =>
    item.shipmentIdentity
      ? [
          {
            key: weeklyAuditHash(agentId, 'shipment', item.shipmentIdentity, item.deliveryDate),
            revision: weeklyAuditHash(item.signalId, item.ingestId, item.momentKey),
            ingestId: item.ingestId,
            dueDay: item.deliveryDate,
            shipment: weeklyAuditHash(agentId, item.shipmentIdentity),
            ...(item.previousDeliveryDate ? { previousDueDay: item.previousDeliveryDate } : {}),
          },
        ]
      : [],
  );
}

export async function collectWeeklyShipments(runtime: WeeklySignalRuntime, task: Records['tasks']) {
  const slot = scheduledSlot(task, weeklyCollectorDefinition('shipment').name);
  const authority = slot && (await runtime.collection.current(task.agentId));
  const now = runtime.now();
  const readSource = runtime.shipmentSource;
  if (
    !slot ||
    !authority ||
    authority.grant.family !== 'shipment' ||
    !task.leaseToken ||
    slot.grantRevision !== authority.grant.revision ||
    slot.at < Date.parse(authority.grant.enrolledAt) ||
    slot.at > +now ||
    +now - slot.at >= WEEKLY_SIGNAL_SLOT_MS ||
    !readSource
  )
    return false;
  const today = ownerLocalDay(authority.grant.timeZone, now);
  const days = [shiftedDay(today, 1)];
  if (+now < +civilHour(today, authority.grant.timeZone, 12)) days.unshift(today);
  const rows = (await Promise.all(days.map((day) => readSource(task.agentId, day, now)))).flat();
  if (!sameWeeklyAuditAuthority(await runtime.collection.current(task.agentId), authority))
    return false;
  const observed = facts(rows, task.agentId);
  if (!observed.length) return false;
  const receiptAt = runtime.now();
  return runtime.collection.append(
    { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
    authority,
    slot.id,
    { kind: 'shipment-source', at: +receiptAt, facts: observed },
    receiptAt,
  );
}

export async function shipmentAuditObserver(
  runtime: WeeklySignalRuntime,
  task: Records['tasks'],
): Promise<ShipmentAuditObserver | undefined> {
  const slot = scheduledSlot(task, DAILY_BRIEFING);
  const authority = slot && (await runtime.collection.current(task.agentId));
  if (
    !slot ||
    !authority ||
    authority.grant.family !== 'shipment' ||
    authority.grant.briefingScheduleId !== slot.scheduleId ||
    slot.at < Date.parse(authority.grant.enrolledAt) ||
    !task.leaseToken
  )
    return undefined;
  const morning = deliveryMorning(new Date(slot.at), authority.grant.timeZone);
  if (!morning) return undefined;
  return async (verdict, items, at) => {
    if (
      deliveryMorning(at, authority.grant.timeZone)?.date !== morning.date ||
      !task.leaseToken ||
      !sameWeeklyAuditAuthority(await runtime.collection.current(task.agentId), authority)
    )
      return;
    const observed = facts(
      items.filter(({ deliveryDate }) => deliveryDate === morning.date),
      task.agentId,
    );
    if (!observed.length) return;
    await runtime.collection.append(
      { agentId: task.agentId, taskId: task.id, leaseToken: task.leaseToken },
      authority,
      `${slot.id}:${task.leaseToken}:${verdict}`,
      { kind: 'shipment-decision', at: +at, taskId: task.id, verdict, facts: observed },
      at,
    );
  };
}

export async function reduceShipmentWeek(
  store: Pick<WeeklySignalAuditRepository, 'shipmentReceipt'>,
  agentId: string,
  report: WeeklyAuditReport,
  window: WeeklyAuditWindow,
  evidence: WeeklySignalEvidence[],
) {
  const sources = evidence.filter((e) => e.kind === 'shipment-source');
  const decisions = evidence.filter((e) => e.kind === 'shipment-decision');
  const before = new Map<string, Array<{ fact: WeeklyShipmentFact; at: number }>>();
  const replacements = new Map<string, number>();
  for (const { at, facts } of sources)
    for (const fact of facts) {
      if (fact.previousDueDay) {
        const previous = `${fact.shipment}:${fact.previousDueDay}`;
        replacements.set(previous, Math.min(at, replacements.get(previous) ?? Infinity));
      }
      if (fact.dueDay < window.startDate || fact.dueDay >= window.endDate) continue;
      const candidates = before.get(fact.key) ?? [];
      candidates.push({ fact, at });
      before.set(fact.key, candidates);
    }
  report.coverage = before.size ? 'partial' : 'unavailable';
  const misses: WeeklyAuditReport['top'] = [];
  for (const [key, samples] of before) {
    const first = samples[0];
    if (!first) continue;
    const { fact } = first;

    report.eligible++;
    const opening = civilHour(fact.dueDay, report.timeZone, 4);
    const deadline = civilHour(fact.dueDay, report.timeZone, 12);
    const observed = decisions
      .filter(({ at }) => at >= +opening && at < +deadline)
      .flatMap((decision) =>
        decision.facts
          .filter(
            (item) =>
              item.key === key &&
              samples.some(
                (sample) =>
                  sample.at < decision.at &&
                  sample.fact.revision === item.revision &&
                  sample.fact.ingestId === item.ingestId &&
                  sample.fact.shipment === item.shipment &&
                  sample.fact.dueDay === item.dueDay,
              ),
          )
          .map((item) => ({ ...decision, item })),
      );
    const checked = new Map(
      observed.map(({ taskId, item }) => [`${taskId}:${item.ingestId}`, { taskId, item }]),
    );
    const receipts = await Promise.all(
      [...checked.values()].map(
        async ({ taskId, item }) =>
          (await store.shipmentReceipt?.(
            agentId,
            taskId,
            item.ingestId,
            item.dueDay,
            report.timeZone,
          )) ?? 'unknown',
      ),
    );
    if (receipts.includes('delivered')) {
      report.delivered++;
      continue;
    }
    const replacementAt = replacements.get(`${fact.shipment}:${fact.dueDay}`);
    if (
      replacementAt !== undefined &&
      replacementAt < +opening &&
      !observed.length &&
      samples.some(({ at }) => at < replacementAt)
    ) {
      report.quiet++;
      continue;
    }
    // Admission and rollback are independent optional writes. A lost write
    // cannot turn this or another task's retry into a confirmed miss.
    const attempts = observed.filter(({ verdict }) => verdict === 'eligible');
    const failures = observed.filter(({ verdict }) => verdict === 'rollback');
    // One rollback cannot account for multiple attempts by a retried task.
    let incomplete = attempts.length !== failures.length;
    for (const failure of failures.sort((a, b) => a.at - b.at)) {
      const index = attempts.findIndex(
        (start) =>
          start.taskId === failure.taskId &&
          start.item.revision === failure.item.revision &&
          start.item.ingestId === failure.item.ingestId &&
          start.at <= failure.at,
      );
      if (index === -1) {
        incomplete = true;
        break;
      }
      attempts.splice(index, 1);
    }
    if (
      !receipts.length ||
      receipts.some((r) => r !== 'absent') ||
      !failures.length ||
      incomplete ||
      observed.some(({ verdict }) => verdict === 'posted' || verdict === 'suppressed') ||
      samples.some(
        ({ at, fact: sample }) =>
          at < +deadline && !observed.some(({ item }) => item.revision === sample.revision),
      )
    ) {
      report.unresolved++;
      continue;
    }
    const failed = failures[0]?.item;
    if (!failed) continue;
    misses.push({
      key,
      deadline: deadline.toISOString(),
      stage: 'delivery',
      sourceRef: weeklyAuditHash(report.scopeKey, key, failed.revision),
    });
  }
  recordWeeklyAuditMisses(report, misses);
}
