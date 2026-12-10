import { createHash } from 'node:crypto';
import { z } from 'zod';

export const WEEKLY_SIGNAL_AUDIT = {
  name: 'weekly-missed-signals',
  job: 'audit.weekly_missed_signals',
  cron: '0 9 * * 1',
  titlePrefix: 'Weekly missed signals · ',
} as const;

const instant = z.string().datetime({ offset: true });
const opaque = z.string().regex(/^[a-f0-9]{64}$/);
const grantSchema = z.object({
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
    schedule.name !== WEEKLY_SIGNAL_AUDIT.name ||
    schedule.cron !== WEEKLY_SIGNAL_AUDIT.cron
  )
    return null;
  const template = schedule.taskTemplate as { job?: unknown; weeklyAuditGrant?: unknown } | null;
  if (template?.job !== WEEKLY_SIGNAL_AUDIT.job) return null;
  const grant = grantSchema.safeParse(template.weeklyAuditGrant);
  return grant.success ? { scheduleId: schedule.id, grant: grant.data } : null;
}

export type WeeklyAuditAuthority = NonNullable<ReturnType<typeof weeklyAuditAuthority>>;

export function sameWeeklyAuditAuthority(
  left: WeeklyAuditAuthority | null,
  right: WeeklyAuditAuthority,
): boolean {
  return (
    left !== null &&
    left.scheduleId === right.scheduleId &&
    left.grant.revision === right.grant.revision &&
    left.grant.accountId === right.grant.accountId &&
    left.grant.calendarId === right.grant.calendarId &&
    left.grant.timeZone === right.grant.timeZone &&
    left.grant.enrolledAt === right.grant.enrolledAt &&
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
const reportSchema = z.object({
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
  ): Promise<WeeklyAuditReceipt[]>;
  file(
    lease: WeeklyAuditLease,
    authority: WeeklyAuditAuthority,
    report: WeeklyAuditReport,
  ): Promise<boolean>;
  listReports(agentId: string, accountKey?: string | null): Promise<WeeklyAuditReport[]>;
}

export function weeklyAuditNoticeMatches(parts: unknown, key: string): boolean {
  return (
    Array.isArray(parts) &&
    parts.some(
      (part) =>
        part?.type === 'data-card' &&
        part.data?.kind === 'proactive-alert' &&
        part.data?.category === 'event' &&
        part.data?.id === key,
    )
  );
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

export const WEEKLY_SIGNAL_RETENTION_MS = 21 * 86_400_000;
export const WEEKLY_SIGNAL_SLOT_MS = 20 * 60_000;

export interface WeeklyAuditFact {
  key: string;
  revision: string;
  startsAt: number;
  eligible: boolean;
  /** Digest of each supported Pulse writer key. */
  momentDigests: string[];
}

export type WeeklySignalEvidence =
  | { kind: 'calendar'; at: number; thru: number; complete: boolean; facts: WeeklyAuditFact[] }
  | {
      kind: 'pulse';
      at: number;
      slot: number;
      coverage: 'complete' | 'failed' | 'unknown';
      held: boolean;
      observed: WeeklyAuditFact[];
      selected: string[];
      eventLeadPreference?: {
        state: 'on' | 'off' | 'unknown';
        observedThrough: number;
        disabled: Array<Pick<WeeklyAuditFact, 'key' | 'revision'>>;
      };
      delivery?: WeeklyAuditReceiptLink & { key: string; revision: string };
    };

export interface WeeklySignalCollectionRepository {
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
  return name === WEEKLY_SIGNAL_AUDIT.name || name === WEEKLY_SIGNAL_COLLECTOR.name;
}
