import type { PulseKindChanges } from './pulse-kind-preferences.js';
import type { Records } from './records.js';

export type OwnerSettings = Pick<
  Records['agents'],
  | 'id'
  | 'name'
  | 'email'
  | 'calendarId'
  | 'phoneE164'
  | 'avatarUrl'
  | 'signature'
  | 'timezone'
  | 'locale'
  | 'workspacePrefix'
  | 'browserProfilePath'
  | 'credentialRefs'
  | 'createdAt'
  | 'updatedAt'
>;

export interface SleepWindow {
  sleepStartMin: number | null;
  sleepEndMin: number | null;
}

export interface SleepDeliveryOptions {
  windDownEnabled?: boolean;
  shortNightEnabled?: boolean;
}

export interface NotificationPreferenceSettings extends Partial<SleepWindow>, SleepDeliveryOptions {
  quietStartMin: number | null;
  quietEndMin: number | null;
  ambientDailyCap: number | null;
}

export type QuietHoursWindow = Pick<
  NotificationPreferenceSettings,
  'quietStartMin' | 'quietEndMin'
>;

export interface HeldPingCounts {
  quietHours: number;
  dailyCap: number;
}

export interface SettingsRepository {
  readonly kind: 'settings-repository';
  getOwner(): Promise<OwnerSettings | null>;
  getNotificationPrefs(agentId: string): Promise<NotificationPreferenceSettings | null>;
  getDisabledPulseKinds(agentId: string): Promise<string[]>;
  patchPulseKindPreferences(agentId: string, changes: PulseKindChanges): Promise<string[]>;
  countHeldPings(agentId: string, since: Date): Promise<HeldPingCounts>;
  updateNotificationPrefs(agentId: string, input: NotificationPreferenceSettings): Promise<boolean>;
  updateQuietHours(agentId: string, window: QuietHoursWindow): Promise<boolean>;
  updateDailyAlertCap(agentId: string, cap: number | null): Promise<boolean>;
  updateSleepWindow(agentId: string, window: SleepWindow & SleepDeliveryOptions): Promise<boolean>;
  updateOwner(
    agentId: string,
    input: { timezone: string; locale: string; signature: string },
  ): Promise<boolean>;
}
