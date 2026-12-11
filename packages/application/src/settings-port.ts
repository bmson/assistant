import type {
  ApprovalPolicyRepository,
  OwnerSettings,
  PulseKindChanges,
  PulseMomentKind,
  QuietHoursWindow,
  ReminderRepository,
  ScheduleRecord,
  ScheduleRepository,
  SettingsRepository,
  SleepDeliveryOptions,
  SleepWindow,
} from '@assistant/persistence';
import {
  isPulseMomentKind,
  pulseMomentKinds,
  reminderScheduleIsActive,
  reminderScheduleTemplate,
  SAVED_NEWS_SEARCH,
} from '@assistant/persistence';

export interface PulseKindSettings {
  kinds: Array<{ id: PulseMomentKind; title: string; enabled: boolean }>;
}

export function parsePulseKindChanges(value: unknown): PulseKindChanges | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  const changes: PulseKindChanges = {};
  for (const [kind, enabled] of entries) {
    if (!isPulseMomentKind(kind) || typeof enabled !== 'boolean') return undefined;
    changes[kind] = enabled;
  }
  return changes;
}

function pulseKindSettings(disabled: string[]): PulseKindSettings {
  return {
    kinds: Object.keys(pulseMomentKinds)
      .filter(isPulseMomentKind)
      .map((id) => ({
        id,
        title: pulseMomentKinds[id],
        enabled: !disabled.includes(id),
      })),
  };
}

export interface DailyAlertLimitSettings {
  timezone: string;
  ambientDailyCap: number | null;
}

export function parseDailyAlertCap(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100)
    return value;
  return undefined;
}

export interface QuietHoursSettings extends QuietHoursWindow {
  timezone: string;
}

export function parseQuietHoursWindow(input: Record<string, unknown>): QuietHoursWindow | null {
  const { quietStartMin, quietEndMin } = input;
  if (quietStartMin === null && quietEndMin === null) return { quietStartMin, quietEndMin };
  if (
    typeof quietStartMin !== 'number' ||
    typeof quietEndMin !== 'number' ||
    !validQuietMinute(quietStartMin) ||
    !validQuietMinute(quietEndMin) ||
    quietStartMin === quietEndMin
  )
    return null;
  return { quietStartMin, quietEndMin };
}

function validQuietMinute(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < 1440;
}

export interface SleepWindowInput {
  sleepStart: string;
  sleepEnd: string;
  windDownEnabled?: boolean;
  shortNightEnabled?: boolean;
}

export interface NotificationPrefsView {
  quietStart: string;
  quietEnd: string;
  ambientDailyCap: string;
  sleepStart: string;
  sleepEnd: string;
  windDownEnabled: boolean;
  shortNightEnabled: boolean;
  heldLast24h: { quietHours: number; dailyCap: number };
}

export interface SettingsOverview {
  agent: OwnerSettings;
  schedules: ScheduleRecord[];
  reminders: Array<{
    id: string;
    text: string;
    kind: 'once' | 'recurring' | 'event_completion';
    status: 'scheduled' | 'delivering';
    nextRunAt: Date | null;
  }>;
  policies: Awaited<ReturnType<ApprovalPolicyRepository['list']>>;
  goalAutomationCount: number;
  notificationPrefs: NotificationPrefsView;
}

export interface SettingsPersistence {
  readonly kind: 'settings-persistence';
  settings: SettingsRepository;
  schedules: ScheduleRepository;
  reminders: ReminderRepository;
  policies: ApprovalPolicyRepository;
}

function minutesToHHMM(minutes: number | null): string {
  if (minutes == null) return '';
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function parseHHMM(value: string): { ok: true; minutes: number | null } | { ok: false } {
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, minutes: null };
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return { ok: false };
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return { ok: false };
  return { ok: true, minutes: hours * 60 + minutes };
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

async function allSchedules(repository: ScheduleRepository, agentId: string) {
  const rows: ScheduleRecord[] = [];
  let afterId: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result = await repository.listPage(agentId, { afterId, limit: 200 });
    if (result.items.some((row) => row.agentId !== agentId))
      throw new Error('Schedule owner mismatch');
    rows.push(...result.items);
    if (result.nextCursor === null) return rows;
    if (!result.items.length || result.nextCursor === afterId)
      throw new Error('Schedule cursor did not advance');
    afterId = result.nextCursor;
  }
  throw new Error(
    'Too many schedules to safely complete this lookup; use a reminder ID for cancellation',
  );
}

export function createSettingsFacade(
  persistence: SettingsPersistence,
  now: () => Date = () => new Date(),
) {
  const owner = async () => {
    const row = await persistence.settings.getOwner();
    if (!row) throw new Error('No agent configured.');
    return row;
  };
  const getDailyAlertLimit = async (agentId: string): Promise<DailyAlertLimitSettings> => {
    const agent = await owner();
    if (agent.id !== agentId || !isValidTimezone(agent.timezone))
      throw new Error('Daily alert limit owner unavailable');
    const prefs = await persistence.settings.getNotificationPrefs(agentId);
    const cap = prefs?.ambientDailyCap ?? null;
    // Firestore can contain a saved zero, which pauses routine phone alerts.
    if (cap !== null && (!Number.isSafeInteger(cap) || cap < 0))
      throw new Error('Saved daily alert limit is invalid');
    return { timezone: agent.timezone, ambientDailyCap: cap };
  };
  const getQuietHours = async (agentId: string): Promise<QuietHoursSettings> => {
    const agent = await owner();
    if (agent.id !== agentId || !isValidTimezone(agent.timezone))
      throw new Error('Quiet hours owner unavailable');
    const prefs = await persistence.settings.getNotificationPrefs(agentId);
    const window = parseQuietHoursWindow({
      quietStartMin: prefs?.quietStartMin,
      quietEndMin: prefs?.quietEndMin,
    });
    return {
      timezone: agent.timezone,
      quietStartMin: window?.quietStartMin ?? null,
      quietEndMin: window?.quietEndMin ?? null,
    };
  };
  return {
    async getPulseKindSettings(agentId: string): Promise<PulseKindSettings> {
      if ((await owner()).id !== agentId)
        throw new Error('Pulse kind preference owner unavailable');
      return pulseKindSettings(await persistence.settings.getDisabledPulseKinds(agentId));
    },
    async updatePulseKindSettings(
      agentId: string,
      changes: PulseKindChanges,
    ): Promise<PulseKindSettings> {
      if ((await owner()).id !== agentId)
        throw new Error('Pulse kind preference owner unavailable');
      return pulseKindSettings(
        await persistence.settings.patchPulseKindPreferences(agentId, changes),
      );
    },
    getDailyAlertLimit,
    async updateDailyAlertLimit(
      agentId: string,
      cap: number | null,
    ): Promise<DailyAlertLimitSettings> {
      const agent = await owner();
      if (
        agent.id !== agentId ||
        !isValidTimezone(agent.timezone) ||
        parseDailyAlertCap(cap) === undefined ||
        !(await persistence.settings.updateDailyAlertCap(agentId, cap))
      )
        throw new Error('Daily alert limit save unavailable');
      return getDailyAlertLimit(agentId);
    },
    getQuietHours,
    async updateQuietHours(agentId: string, window: QuietHoursWindow): Promise<QuietHoursSettings> {
      const agent = await owner();
      if (
        agent.id !== agentId ||
        !isValidTimezone(agent.timezone) ||
        !parseQuietHoursWindow({ ...window }) ||
        !(await persistence.settings.updateQuietHours(agentId, window))
      )
        throw new Error('Quiet hours save unavailable');
      return getQuietHours(agentId);
    },
    async getOverview(): Promise<SettingsOverview> {
      const agent = await owner();
      const [scheduleRows, policies, prefs, heldLast24h] = await Promise.all([
        allSchedules(persistence.schedules, agent.id),
        persistence.policies.list(agent.id),
        persistence.settings.getNotificationPrefs(agent.id),
        persistence.settings.countHeldPings(agent.id, new Date(now().getTime() - 24 * 3600 * 1000)),
      ]);
      scheduleRows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      const reminderSchedules = scheduleRows.filter((row) => row.name.startsWith('reminder:'));
      return {
        agent,
        schedules: scheduleRows.filter(
          (row) =>
            row.name !== SAVED_NEWS_SEARCH &&
            !row.name.startsWith('goal:') &&
            !row.name.startsWith('reminder:'),
        ),
        reminders: reminderSchedules.filter(reminderScheduleIsActive).map((row) => {
          const template = reminderScheduleTemplate(row.taskTemplate);
          return {
            id: row.id,
            text: template.reminderText ?? '',
            kind: template.reminderKind ?? ('recurring' as const),
            status: row.enabled ? ('scheduled' as const) : ('delivering' as const),
            nextRunAt: row.nextRunAt,
          };
        }),
        policies,
        goalAutomationCount: scheduleRows.filter((row) => row.name.startsWith('goal:')).length,
        notificationPrefs: {
          quietStart: minutesToHHMM(prefs?.quietStartMin ?? null),
          quietEnd: minutesToHHMM(prefs?.quietEndMin ?? null),
          ambientDailyCap: prefs?.ambientDailyCap == null ? '' : String(prefs.ambientDailyCap),
          sleepStart: minutesToHHMM(prefs?.sleepStartMin ?? null),
          sleepEnd: minutesToHHMM(prefs?.sleepEndMin ?? null),
          windDownEnabled: prefs?.windDownEnabled === true,
          shortNightEnabled: prefs?.shortNightEnabled === true,
          heldLast24h,
        },
      };
    },
    async updateSleepWindow(agentId: string, input: SleepWindowInput): Promise<{ error?: string }> {
      const start = typeof input.sleepStart === 'string' && parseHHMM(input.sleepStart);
      const end = typeof input.sleepEnd === 'string' && parseHHMM(input.sleepEnd);
      if (
        !start ||
        !end ||
        !start.ok ||
        !end.ok ||
        (!(start.minutes === null && end.minutes === null) &&
          (start.minutes === null || end.minutes === null || start.minutes <= end.minutes))
      ) {
        return { error: 'Choose an overnight window that crosses midnight, or clear both times.' };
      }
      const agent = await owner();
      const { windDownEnabled, shortNightEnabled } = input;
      if (
        (windDownEnabled !== undefined && typeof windDownEnabled !== 'boolean') ||
        (shortNightEnabled !== undefined && typeof shortNightEnabled !== 'boolean')
      )
        return { error: 'Choose whether to turn each sleep option on or off.' };
      const window: SleepWindow & SleepDeliveryOptions = {
        sleepStartMin: start.minutes,
        sleepEndMin: end.minutes,
        ...(windDownEnabled !== undefined ? { windDownEnabled } : {}),
        ...(shortNightEnabled !== undefined ? { shortNightEnabled } : {}),
      };
      if (
        agent.id !== agentId ||
        !isValidTimezone(agent.timezone) ||
        !(await persistence.settings.updateSleepWindow(agentId, window))
      ) {
        return { error: 'The sleep window could not be saved.' };
      }
      const saved = await persistence.settings.getNotificationPrefs(agentId);
      return saved?.sleepStartMin === window.sleepStartMin &&
        saved?.sleepEndMin === window.sleepEndMin &&
        (windDownEnabled === undefined || saved?.windDownEnabled === windDownEnabled) &&
        (shortNightEnabled === undefined || saved?.shortNightEnabled === shortNightEnabled)
        ? {}
        : { error: 'The saved sleep window could not be confirmed.' };
    },
    async updateNotificationPrefs(input: {
      quietStart: string;
      quietEnd: string;
      ambientDailyCap: string;
    }): Promise<{ error?: string }> {
      const start = parseHHMM(input.quietStart);
      const end = parseHHMM(input.quietEnd);
      if (!start.ok || !end.ok) return { error: 'Quiet hours need HH:MM times, or be left empty.' };
      const capRaw = input.ambientDailyCap.trim();
      const ambientDailyCap = parseDailyAlertCap(capRaw === '' ? null : Number(capRaw));
      if (ambientDailyCap === undefined)
        return { error: 'The daily ping limit must be a whole number between 1 and 100.' };
      const agent = await persistence.settings.getOwner();
      if (!agent) return { error: 'No agent configured.' };
      const both = start.minutes != null && end.minutes != null;
      const updated = await persistence.settings.updateNotificationPrefs(agent.id, {
        quietStartMin: both ? start.minutes : null,
        quietEndMin: both ? end.minutes : null,
        ambientDailyCap,
      });
      return updated ? {} : { error: 'No agent configured.' };
    },
    async updateAssistantSettings(input: {
      timezone: string;
      locale: string;
      signature: string;
    }): Promise<{ error?: string }> {
      const timezone = input.timezone.trim();
      const locale = input.locale.trim().slice(0, 20);
      if (!isValidTimezone(timezone)) return { error: `Unknown timezone "${timezone}".` };
      if (!locale) return { error: 'Locale is required.' };
      const agent = await persistence.settings.getOwner();
      if (!agent) return { error: 'No agent configured.' };
      const updated = await persistence.settings.updateOwner(agent.id, {
        timezone,
        locale,
        signature: input.signature.trim().slice(0, 500),
      });
      return updated ? {} : { error: 'No agent configured.' };
    },
    async setRecurringJobEnabled(scheduleId: string, enabled: boolean) {
      const agent = await owner();
      return persistence.schedules.setOwnerEnabled(agent.id, scheduleId, enabled);
    },
    async deleteReminder(reminderId: string) {
      const agent = await owner();
      return (await persistence.reminders.cancel(agent.id, reminderId, now())).cancelled;
    },
    async setApprovalPolicyEnabled(policyId: string, enabled: boolean): Promise<void> {
      const agent = await owner();
      await persistence.policies.setEnabled(agent.id, policyId, enabled);
    },
    async deleteApprovalPolicy(policyId: string): Promise<void> {
      const agent = await owner();
      await persistence.policies.delete(agent.id, policyId);
    },
  };
}
