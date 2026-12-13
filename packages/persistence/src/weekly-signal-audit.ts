import { createHash } from 'node:crypto';
import { z } from 'zod';
import { commitmentDueMomentKey } from './pulse.js';
import type { Records } from './records.js';

export const WEEKLY_SIGNAL_AUDIT = {
  name: 'weekly-missed-signals',
  job: 'audit.weekly_missed_signals',
  cron: '0 9 * * 1',
  titlePrefix: 'Weekly missed signals · ',
} as const;

export type WeeklyAuditFamily = 'calendar' | 'commitment' | 'shipment' | 'school' | 'renewal';
export const WEEKLY_COMMITMENT_SOURCE = 'owner-commitments';
export const WEEKLY_COMMITMENT_AUDIT = {
  ...WEEKLY_SIGNAL_AUDIT,
  name: 'weekly-missed-commitments',
  titlePrefix: WEEKLY_SIGNAL_AUDIT.titlePrefix + 'Commitments · ',
} as const;

export const WEEKLY_SHIPMENT_SOURCE = 'owner-admitted-shipments';
export const WEEKLY_SHIPMENT_AUDIT = {
  ...WEEKLY_SIGNAL_AUDIT,
  name: 'weekly-missed-shipments',
  titlePrefix: WEEKLY_SIGNAL_AUDIT.titlePrefix + 'Shipments · ',
} as const;

export const WEEKLY_OWNER_SCHOOL_SOURCE = 'owner-authored-school-forms';
export const WEEKLY_OWNER_SCHOOL_AUDIT = {
  ...WEEKLY_SIGNAL_AUDIT,
  name: 'weekly-missed-owner-school-forms',
  titlePrefix: WEEKLY_SIGNAL_AUDIT.titlePrefix + 'Owner school forms · ',
} as const;

export const WEEKLY_RENEWAL_AUDIT_SOURCE = 'owner-weekly-renewals';
export const WEEKLY_RENEWAL_AUDIT = {
  ...WEEKLY_SIGNAL_AUDIT,
  name: 'weekly-missed-renewal-leads',
  titlePrefix: `${WEEKLY_SIGNAL_AUDIT.titlePrefix}Renewal reminders · `,
} as const;

export function weeklyAuditDefinition(family?: WeeklyAuditFamily) {
  if (family === 'renewal') return WEEKLY_RENEWAL_AUDIT;
  if (family === 'school') return WEEKLY_OWNER_SCHOOL_AUDIT;
  if (family === 'shipment') return WEEKLY_SHIPMENT_AUDIT;
  return family === 'commitment' ? WEEKLY_COMMITMENT_AUDIT : WEEKLY_SIGNAL_AUDIT;
}

const instant = z.string().datetime({ offset: true });
const opaque = z.string().regex(/^[a-f0-9]{64}$/);
const grantSchema = z.object({
  family: z.enum(['commitment', 'shipment', 'school', 'renewal']).optional(),
  revision: z.string().uuid(),
  accountId: z.string().min(1).max(256),
  calendarId: z.string().min(1).max(256),
  timeZone: z
    .string()
    .min(1)
    .max(100)
    .refine((timeZone) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone });
        return true;
      } catch {
        return false;
      }
    }),
  enrolledAt: instant,
  pulseScheduleId: z.string().uuid().optional(),
  briefingScheduleId: z.string().uuid().optional(),
  eveningScheduleId: z.string().uuid().optional(),
  renewalLeadScheduleId: z.string().uuid().optional(),
  renewalReviewScheduleId: z.string().uuid().optional(),
  renewalGrantRevision: z
    .string()
    .regex(/^weekly-renewals:v1:[a-f0-9-]{36}$/u)
    .optional(),
  pulseCadence: z.union([z.literal(10), z.literal(20)]).optional(),
});

export type WeeklyAuditGrant = z.infer<typeof grantSchema>;
type AuditSchedule = {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  enabled: boolean;
  taskTemplate: unknown;
  seedReviewRequired?: boolean;
};

export function weeklyAuditAuthority(schedule: AuditSchedule | undefined, agentId: string) {
  if (
    !schedule ||
    schedule.agentId !== agentId ||
    !schedule.enabled ||
    schedule.seedReviewRequired ||
    schedule.cron !== WEEKLY_SIGNAL_AUDIT.cron
  )
    return null;
  const template = schedule.taskTemplate as { job?: unknown; weeklyAuditGrant?: unknown } | null;
  if (template?.job !== WEEKLY_SIGNAL_AUDIT.job) return null;
  const grant = grantSchema.safeParse(template.weeklyAuditGrant);
  if (!grant.success || weeklyAuditDefinition(grant.data.family).name !== schedule.name)
    return null;
  if (
    grant.data.family === 'commitment' &&
    (grant.data.accountId !== WEEKLY_COMMITMENT_SOURCE ||
      grant.data.calendarId !== WEEKLY_COMMITMENT_SOURCE ||
      !grant.data.pulseScheduleId ||
      !grant.data.pulseCadence)
  )
    return null;
  if (
    grant.data.family === 'shipment' &&
    (grant.data.accountId !== WEEKLY_SHIPMENT_SOURCE ||
      grant.data.calendarId !== WEEKLY_SHIPMENT_SOURCE ||
      !grant.data.briefingScheduleId ||
      grant.data.pulseScheduleId)
  )
    return null;
  if (
    grant.data.family === 'school' &&
    (grant.data.accountId !== WEEKLY_OWNER_SCHOOL_SOURCE ||
      grant.data.calendarId !== WEEKLY_OWNER_SCHOOL_SOURCE ||
      !grant.data.briefingScheduleId ||
      grant.data.pulseScheduleId)
  )
    return null;
  if (
    grant.data.family === 'renewal' &&
    (grant.data.accountId !== WEEKLY_RENEWAL_AUDIT_SOURCE ||
      grant.data.calendarId !== WEEKLY_RENEWAL_AUDIT_SOURCE ||
      !grant.data.renewalLeadScheduleId ||
      !grant.data.renewalReviewScheduleId ||
      !grant.data.renewalGrantRevision ||
      grant.data.pulseScheduleId)
  )
    return null;
  return { scheduleId: schedule.id, grant: grant.data };
}

export type WeeklyAuditAuthority = NonNullable<ReturnType<typeof weeklyAuditAuthority>>;

export function sameWeeklyAuditAuthority(
  left: WeeklyAuditAuthority | null,
  right: WeeklyAuditAuthority,
): boolean {
  return (
    left !== null &&
    left.grant.family === right.grant.family &&
    left.scheduleId === right.scheduleId &&
    left.grant.revision === right.grant.revision &&
    left.grant.accountId === right.grant.accountId &&
    left.grant.calendarId === right.grant.calendarId &&
    left.grant.timeZone === right.grant.timeZone &&
    left.grant.enrolledAt === right.grant.enrolledAt &&
    left.grant.briefingScheduleId === right.grant.briefingScheduleId &&
    left.grant.eveningScheduleId === right.grant.eveningScheduleId &&
    left.grant.renewalLeadScheduleId === right.grant.renewalLeadScheduleId &&
    left.grant.renewalReviewScheduleId === right.grant.renewalReviewScheduleId &&
    left.grant.renewalGrantRevision === right.grant.renewalGrantRevision &&
    left.grant.pulseScheduleId === right.grant.pulseScheduleId &&
    left.grant.pulseCadence === right.grant.pulseCadence
  );
}

export const weeklyAuditStage = z.enum([
  'scheduling',
  'source-read',
  'selection',
  'delivery',
  'timing',
]);
export type WeeklyAuditStage = z.infer<typeof weeklyAuditStage>;
const count = z.number().int().nonnegative();
const weekDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const reportSchema = z
  .object({
    family: z.enum(['commitment', 'shipment', 'school', 'renewal']).optional(),
    scheduleId: z.string().uuid(),
    grantRevision: z.string().uuid(),
    scopeKey: opaque,
    startDate: weekDate,
    endDate: weekDate,
    timeZone: z.string().min(1).max(100),
    coverage: z.enum(['complete', 'partial', 'unavailable']),
    eligible: count,
    delivered: count,
    quiet: count,
    misses: count,
    missesByStage: z.record(weeklyAuditStage, count).optional(),
    unresolved: count,
    top: z
      .array(
        z.object({
          key: opaque,
          sourceRef: opaque,
          deadline: instant,
          stage: weeklyAuditStage,
        }),
      )
      .max(5),
  })
  .refine(({ misses, missesByStage, top }) => {
    if (!missesByStage) return true;
    const stages = weeklyAuditStage.options;
    return (
      stages.reduce((sum, stage) => sum + missesByStage[stage], 0) === misses &&
      stages.every(
        (stage) => top.filter((miss) => miss.stage === stage).length <= missesByStage[stage],
      )
    );
  });

export type WeeklyAuditReport = z.infer<typeof reportSchema>;

export function weeklyAuditReport(change: unknown): WeeklyAuditReport | null {
  const input = (change as { weeklyMissedSignalAudit?: unknown } | null)?.weeklyMissedSignalAudit;
  const result = reportSchema.safeParse(input);
  return result.success ? result.data : null;
}

export function isWeeklyAuditProposal(row: { kind: string; title: string }): boolean {
  return row.kind === 'note' && row.title.startsWith(WEEKLY_SIGNAL_AUDIT.titlePrefix);
}

export type WeeklyAuditReceiptLink = { momentId: string; messageId: string };
export type WeeklyAuditReceipt = WeeklyAuditReceiptLink & { key: string; deliveredAt: Date };
export type WeeklyAuditLease = { agentId: string; taskId: string; leaseToken: string };

export interface WeeklySignalAuditRepository {
  authority(agentId: string, scheduleId: string): Promise<WeeklyAuditAuthority | null>;
  receipts(
    agentId: string,
    links: readonly WeeklyAuditReceiptLink[],
    family?: WeeklyAuditFamily,
  ): Promise<WeeklyAuditReceipt[]>;
  file(
    lease: WeeklyAuditLease,
    authority: WeeklyAuditAuthority,
    report: WeeklyAuditReport,
  ): Promise<boolean>;
  commitmentBriefingReceipts?(
    agentId: string,
    from: Date,
    until: Date,
  ): Promise<Array<{ digest: string; at: Date }>>;
  shipmentReceipt?(
    agentId: string,
    taskId: string,
    ingestId: string,
    day: string,
    timeZone: string,
  ): Promise<'delivered' | 'absent' | 'unknown'>;
  listReports(
    agentId: string,
    accountKey?: string | null,
    family?: WeeklyAuditFamily,
  ): Promise<WeeklyAuditReport[]>;
}

export function weeklyAuditNoticeMatches(
  parts: unknown,
  key: string,
  family?: WeeklyAuditFamily,
): boolean {
  return (
    Array.isArray(parts) &&
    parts.some(
      (part) =>
        part?.type === 'data-card' &&
        part.data?.kind === 'proactive-alert' &&
        part.data?.category ===
          (family === 'shipment' ? 'email' : family === 'commitment' ? 'commitment' : 'event') &&
        part.data?.id === key,
    )
  );
}

export function weeklyBriefingCommitmentKeys(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) => {
    if (
      part?.type !== 'data-card' ||
      part.data?.kind !== 'proactive-alert' ||
      part.data?.category !== 'commitment' ||
      typeof part.data?.id !== 'string'
    )
      return [];
    const match = /^morning-commitment:([0-9a-f-]{36}):(\d{1,15})$/i.exec(part.data.id);
    if (!match?.[1] || !match[2]) return [];
    return [commitmentDueMomentKey(match[1], new Date(Number(match[2])))];
  });
}

export function weeklyAuditHash(...fields: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function weeklyAuditScopeKey(agentId: string, authority: WeeklyAuditAuthority): string {
  const { grant, scheduleId } = authority;
  return weeklyAuditHash(
    agentId,
    scheduleId,
    grant.revision,
    grant.accountId,
    grant.calendarId,
    grant.timeZone,
    grant.enrolledAt,
    ...(grant.briefingScheduleId ? [grant.briefingScheduleId] : []),
    ...(grant.eveningScheduleId ? [grant.eveningScheduleId] : []),
    ...(grant.renewalLeadScheduleId && grant.renewalReviewScheduleId && grant.renewalGrantRevision
      ? [grant.renewalLeadScheduleId, grant.renewalReviewScheduleId, grant.renewalGrantRevision]
      : []),
    ...(grant.pulseScheduleId && grant.pulseCadence
      ? [grant.pulseScheduleId, String(grant.pulseCadence)]
      : []),
  );
}

export function reportMatchesWeeklyAuthority(
  report: WeeklyAuditReport,
  agentId: string,
  authority: WeeklyAuditAuthority | null,
): boolean {
  return Boolean(
    authority &&
      report.family === authority.grant.family &&
      report.scopeKey === weeklyAuditScopeKey(agentId, authority) &&
      report.grantRevision === authority.grant.revision &&
      report.scheduleId === authority.scheduleId &&
      report.timeZone === authority.grant.timeZone,
  );
}

export const WEEKLY_SIGNAL_COLLECTOR = {
  name: 'weekly-missed-signal-collector',
  job: 'audit.collect_calendar',
  cron: '*/20 * * * *',
} as const;

export function weeklyCollectorDefinition(family?: WeeklyAuditFamily) {
  if (family === 'renewal')
    return {
      ...WEEKLY_SIGNAL_COLLECTOR,
      name: 'weekly-missed-renewal-collector',
      cron: '40 17 * * 2-6',
    };
  if (family === 'school')
    return { ...WEEKLY_SIGNAL_COLLECTOR, name: 'weekly-missed-owner-school-collector' };
  if (family === 'shipment')
    return { ...WEEKLY_SIGNAL_COLLECTOR, name: 'weekly-missed-shipment-collector' };
  return family === 'commitment'
    ? { ...WEEKLY_SIGNAL_COLLECTOR, name: 'weekly-missed-commitment-collector' }
    : WEEKLY_SIGNAL_COLLECTOR;
}

export const WEEKLY_SIGNAL_RETENTION_MS = 21 * 86_400_000;
export const WEEKLY_SIGNAL_SLOT_MS = 20 * 60_000;

export interface WeeklyAuditFact {
  key: string;
  revision: string;
  startsAt: number;
  eligible: boolean;
  /** Digest of each supported Pulse writer key. */
  momentDigests: string[];
  snoozedUntil?: number;
}

type WeeklySignalPreference = {
  state: 'on' | 'off' | 'unknown';
  observedThrough: number;
  disabled: Array<Pick<WeeklyAuditFact, 'key' | 'revision'>>;
};

export interface WeeklyShipmentFact {
  key: string;
  revision: string;
  ingestId: string;
  dueDay: string;
  shipment: string;
  previousDueDay?: string;
}

export interface OwnerSchoolAuditFact {
  key: string;
  revision: string;
  sourceRef: string;
}

export interface WeeklyRenewalAuditFact {
  receiptRef: string;
  key: string;
  revision: string;
  sourceRef: string;
}

export type WeeklySignalEvidence =
  | { kind: 'renewal-lead-unbound-receipt'; at: number; receiptRef: string }
  | { kind: 'renewal-lead-source'; at: number; day: string; facts: WeeklyRenewalAuditFact[] }
  | {
      kind: 'renewal-lead-result';
      at: number;
      day: string;
      attempt: string;
      verdict: 'attempt' | 'saved' | 'held-capacity' | 'rollback';
      facts: WeeklyRenewalAuditFact[];
      noticeRef?: string;
    }
  | {
      kind: 'owner-school-phase';
      at: number;
      cutoffDate: string;
      phase: 'morning' | 'evening';
      verdict: 'attempt' | 'saved' | 'quiet' | 'rollback';
      attempt: string;
      facts: OwnerSchoolAuditFact[];
      noticeRef?: string;
    }
  | {
      kind: 'owner-school-source';
      at: number;
      cutoffDate: string;
      facts: OwnerSchoolAuditFact[];
    }
  | { kind: 'shipment-source'; at: number; facts: WeeklyShipmentFact[] }
  | {
      kind: 'shipment-decision';
      at: number;
      taskId: string;
      facts: WeeklyShipmentFact[];
      verdict: 'eligible' | 'suppressed' | 'rollback' | 'posted';
    }
  | {
      kind: 'calendar' | 'commitments';
      at: number;
      thru: number;
      complete: boolean;
      facts: WeeklyAuditFact[];
    }
  | {
      kind: 'pulse';
      at: number;
      slot: number;
      coverage: 'complete' | 'failed' | 'unknown';
      held: boolean;
      observed: WeeklyAuditFact[];
      selected: string[];
      eventLeadPreference?: WeeklySignalPreference;
      commitmentPreference?: WeeklySignalPreference;
      delivery?: WeeklyAuditReceiptLink & { key: string; revision: string };
    };

type WeeklyCommitmentRow = Pick<
  Records['commitments'],
  'id' | 'dueAt' | 'status' | 'resolvedAt' | 'snoozedUntil'
>;

export function boundedWeeklyCommitmentFacts(rows: WeeklyCommitmentRow[]) {
  const facts = rows.slice(0, 30).flatMap(({ id, dueAt, status, resolvedAt, snoozedUntil }) => {
    if (!(dueAt instanceof Date) || !Number.isFinite(dueAt.getTime())) return [];
    if (status === 'snoozed' && !(snoozedUntil instanceof Date)) return [];
    return [
      {
        id,
        dueAt,
        eligible: !resolvedAt && (status === 'open' || status === 'stale' || status === 'snoozed'),
        ...(snoozedUntil instanceof Date ? { snoozedUntil } : {}),
      },
    ];
  });
  return { complete: facts.length === rows.length, facts };
}

export interface WeeklySignalCollectionRepository {
  readCommitments(
    lease: WeeklyAuditLease,
    authority: WeeklyAuditAuthority,
    from: Date,
    until: Date,
  ): Promise<ReturnType<typeof boundedWeeklyCommitmentFacts>>;
  current(agentId: string): Promise<WeeklyAuditAuthority | null>;
  revision(agentId: string): Promise<string | null>;
  change(
    agentId: string,
    expectedRevision: string | null,
    grant: WeeklyAuditGrant | null,
    now: Date,
  ): Promise<boolean>;
  append(
    lease: WeeklyAuditLease,
    authority: WeeklyAuditAuthority,
    id: string,
    evidence: WeeklySignalEvidence,
    now: Date,
  ): Promise<boolean>;
  read(
    agentId: string,
    authority: WeeklyAuditAuthority,
    from: Date,
    until: Date,
    now: Date,
  ): Promise<WeeklySignalEvidence[]>;
  prune(now: Date): Promise<number>;
}

export function weeklyScheduleTemplate(
  grant: WeeklyAuditGrant | null,
  weeklyAuditManagementRevision: string,
) {
  return {
    weeklyAuditManagementRevision,
    type: 'scheduled',
    job: WEEKLY_SIGNAL_AUDIT.job,
    ...(grant ? { weeklyAuditGrant: grant, weeklyAuditGrantRevision: grant.revision } : {}),
  };
}

export function collectorScheduleTemplate(grant: WeeklyAuditGrant | null) {
  return {
    type: 'scheduled',
    job: WEEKLY_SIGNAL_COLLECTOR.job,
    ...(grant ? { weeklyAuditGrantRevision: grant.revision } : {}),
  };
}

/** A changed configured Pulse credential requires a fresh grant. */
export function weeklyPulseAccountKey(email: string, clientId: string, refreshToken: string) {
  if (!email || !clientId || !refreshToken) return null;
  return weeklyAuditHash('weekly-audit-pulse-account', email.toLowerCase(), clientId, refreshToken);
}

export function weeklyAuditManagementRevision(schedule: AuditSchedule | undefined) {
  if (!schedule) return null;
  const template = schedule.taskTemplate as { weeklyAuditManagementRevision?: unknown } | null;
  return typeof template?.weeklyAuditManagementRevision === 'string'
    ? template.weeklyAuditManagementRevision
    : (weeklyAuditAuthority(schedule, schedule.agentId)?.grant.revision ?? null);
}

export function supportedWeeklyAuditPulse(schedule: AuditSchedule | null | undefined) {
  if (
    !schedule ||
    schedule.name !== 'pulse' ||
    !schedule.enabled ||
    schedule.seedReviewRequired ||
    (schedule.taskTemplate as { job?: unknown })?.job !== 'pulse.check'
  )
    return null;
  const cadence =
    schedule.cron === '*/10 * * * *' ? 10 : schedule.cron === '*/20 * * * *' ? 20 : null;
  return cadence ? { pulseScheduleId: schedule.id, pulseCadence: cadence as 10 | 20 } : null;
}

export function isWeeklySignalSchedule(name: string) {
  return [
    WEEKLY_SIGNAL_AUDIT.name,
    WEEKLY_OWNER_SCHOOL_AUDIT.name,
    WEEKLY_RENEWAL_AUDIT.name,
    weeklyCollectorDefinition('renewal').name,
    weeklyCollectorDefinition('school').name,
    WEEKLY_SIGNAL_COLLECTOR.name,
    WEEKLY_COMMITMENT_AUDIT.name,
    weeklyCollectorDefinition('commitment').name,
    WEEKLY_SHIPMENT_AUDIT.name,
    weeklyCollectorDefinition('shipment').name,
  ].includes(name);
}

type WeeklyAuditMiss = WeeklyAuditReport['top'][number];

function compareMisses(a: WeeklyAuditMiss, b: WeeklyAuditMiss) {
  return Date.parse(a.deadline) - Date.parse(b.deadline) || a.key.localeCompare(b.key);
}

function emptyStageCounts(): Record<WeeklyAuditStage, number> {
  return { scheduling: 0, 'source-read': 0, selection: 0, delivery: 0, timing: 0 };
}

export function recordWeeklyAuditMisses(report: WeeklyAuditReport, misses: WeeklyAuditMiss[]) {
  const counts = emptyStageCounts();
  for (const miss of misses) counts[miss.stage]++;
  report.misses = misses.length;
  report.missesByStage = counts;
  report.top = misses.sort(compareMisses).slice(0, 5);
}

export function rankWeeklyAuditStages(reports: readonly WeeklyAuditReport[]) {
  const counts = emptyStageCounts();
  let unattributed = 0;
  for (const report of reports) {
    if (report.missesByStage) {
      for (const stage of weeklyAuditStage.options) counts[stage] += report.missesByStage[stage];
    } else {
      for (const miss of report.top) counts[miss.stage]++;
      unattributed += Math.max(0, report.misses - report.top.length);
    }
  }
  const stages = weeklyAuditStage.options
    .map((stage) => ({ stage, count: counts[stage] }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count);
  return { stages, unattributed };
}

export function rankWeeklyAuditMisses(reports: readonly WeeklyAuditReport[]) {
  return reports
    .flatMap((report) =>
      report.top.map((miss) => ({ ...miss, family: report.family ?? ('calendar' as const) })),
    )
    .sort(compareMisses)
    .slice(0, 5);
}
