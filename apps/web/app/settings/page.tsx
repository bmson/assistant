import { existsSync } from 'node:fs';
import { leaveTripSettingsView } from '@assistant/application/leave-trip';
import { envFile, leaveTripsEnabled, loadConfig } from '@assistant/config';
import { readyG2FirestoreActivation } from '@assistant/config/g2-activation';
import { householdCalendarProtectionEnabled } from '@assistant/config/google-calendar';
import { headers } from 'next/headers';
import Link from 'next/link';
import type { ComponentProps } from 'react';
import { SecurityClient } from '@/app/security/security-client';
import { authMode, requireOwner } from '@/auth';
import { getMobileAccessToken, hasMobileTokenRotationCapability } from '@/lib/mobile-access-token';
import {
  getWorkspaceSettings,
  homeWeatherSettingsPorts,
  householdHandoffSettingsView,
  isMcpOAuthConfigured,
  leaveTripSettingsPorts,
  listOwnerMcpConnections,
  newsSettingsService,
  newsSettingsWritesAllowed,
  savedNewsSearchSettings,
  savedPlacesSettingsPorts,
  weeklyAuditSettings,
  weeklyCommitmentAuditSettings,
  weeklySchoolAuditSettings,
  weeklyShipmentAuditSettings,
} from '@/lib/server';
import { projectStandingApprovalPolicy } from '@/lib/standing-approval-view';
import { btn, Card, PageHeader, PageShell, SectionHeading } from '@/lib/ui';
import {
  getSchoolDeadlineSetting,
  getWeeklyRenewalSetting,
  setSchoolDeadlineSetting,
  setWeeklyRenewalSetting,
} from './actions';
import { DerivedHealthPanel } from './derived-health-panel';
import { HomeWeatherForm } from './home-weather-form';
import { HouseholdCalendarSharing } from './household-calendar-sharing';
import { HouseholdHandoffPanel } from './household-handoff-panel';
import { HouseholdMailSharing } from './household-mail-sharing';
import { LeaveTripPanel } from './leave-trip-panel';
import { McpConnectionsPanel } from './mcp-connections';
import { MobileTokenPanel } from './mobile-token';
import { NewsPanel } from './news-panel';
import { SavedPlacesPanel } from './saved-places-panel';
import { SleepWindowForm } from './sleep-window-form';
import { StandingApprovals } from './standing-approvals';
import {
  WeeklyAuditControls,
  WeeklyCommitmentAuditControls,
  WeeklySchoolAuditControls,
  WeeklyShipmentAuditControls,
} from './weekly-audit-controls';

export const metadata = { title: 'Settings' };
export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const owner = await requireOwner();
  const config = loadConfig();
  const requestHeaders = await headers();
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host');
  const proto = requestHeaders.get('x-forwarded-proto') ?? 'http';
  const serverUrl = host ? `${proto}://${host}` : config.AUTH_URL;
  const token = authMode === 'passkey' ? '' : await getMobileAccessToken();
  const [
    settings,
    homeWeather,
    householdHandoff,
    savedPlaces,
    householdCalendarSharing,
    householdMailSharing,
    news,
    audit,
    commitmentAudit,
    shipmentAudit,
    schoolAudit,
    schoolDeadlines,
    weeklyRenewals,
    newsSearch,
  ] = await Promise.all([
    getWorkspaceSettings(),
    homeWeatherSettingsPorts()
      .then(async ({ repository, agentId }) => {
        const choice = await repository.getHomeWeather(agentId);
        return choice ? { city: choice.city, enabled: choice.enabled } : null;
      })
      .catch(() => undefined),
    householdHandoffSettingsView().catch(() => null),
    savedPlacesSettingsPorts()
      .then(({ repository, agentId }) => repository.list(agentId))
      .catch(() => undefined),
    householdCalendarProtectionEnabled(config) ? HouseholdCalendarSharing() : null,
    config.GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED ? HouseholdMailSharing() : null,
    newsSettingsService()
      .then((service) => service.view())
      .catch(() => undefined),
    weeklyAuditSettings().catch(() => null),
    weeklyCommitmentAuditSettings().catch(() => null),
    weeklyShipmentAuditSettings().catch(() => null),
    weeklySchoolAuditSettings().catch(() => null),
    getSchoolDeadlineSetting().catch(() => undefined),
    getWeeklyRenewalSetting().catch(() => undefined),
    savedNewsSearchSettings()
      .then((service) => service.view())
      .catch(() => undefined),
  ]);
  const leaveEnabled = leaveTripsEnabled(config);
  const leaveTrip = await leaveTripSettingsPorts()
    .then(async ({ trips, agentId }) => leaveTripSettingsView((await trips.read(agentId)).record))
    .catch(() => undefined);
  let mcpConnections: ComponentProps<typeof McpConnectionsPanel>['connections'] | null = null;
  try {
    mcpConnections = await listOwnerMcpConnections();
  } catch {
    // An unreadable inventory must not be presented as an empty connection list.
  }
  const standingPolicies = settings.policies.map((policy) =>
    projectStandingApprovalPolicy(policy, config.PHONE_CALL_TO_OWNER_GRANT_ENABLED),
  );
  return (
    <PageShell size="reading" className="grid gap-8">
      <PageHeader title="Settings" intro="Connect your iPhone and manage your assistant account." />
      {authMode === 'passkey' ? (
        <>
          <SecurityClient serverUrl={serverUrl} mode="pairing" />
          <section className="grid gap-4 border-t border-edge/70 pt-8 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <div className="grid gap-2">
              <SectionHeading title="Access and recovery" />
              <p className="max-w-[60ch] text-sm leading-6 text-muted">
                Manage your passkeys, save a recovery code, or sign out of browser sessions.
              </p>
            </div>
            <div>
              <Link href="/security" className={btn.outline}>
                Manage security
              </Link>
            </div>
          </section>
        </>
      ) : (
        <section>
          <SectionHeading title="Mobile app connection" />
          <Card className="mt-4">
            <MobileTokenPanel
              maskedToken={token ? `${token.slice(0, 6)}…${token.slice(-4)}` : null}
              serverUrl={serverUrl}
              canRotate={existsSync(envFile) || hasMobileTokenRotationCapability(config)}
            />
          </Card>
        </section>
      )}
      <section className="grid gap-4 border-t border-edge/70 pt-8 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
        <div className="grid gap-2">
          <SectionHeading title="Improvements" />
          <p className="text-sm text-muted">
            Review weekly missed-signal reports for sources you authorize.
          </p>
        </div>
        <div>
          <Link href="/improvements/weekly" className={btn.outline} prefetch={false}>
            Open weekly Improvements
          </Link>
        </div>
        {audit && <WeeklyAuditControls {...audit} />}
        {commitmentAudit && <WeeklyCommitmentAuditControls {...commitmentAudit} />}
        {shipmentAudit && <WeeklyShipmentAuditControls {...shipmentAudit} />}
        {schoolAudit && <WeeklySchoolAuditControls {...schoolAudit} />}
      </section>
      <section id="connected-tools" className="grid gap-4">
        <SectionHeading title="Connected tools" />
        {mcpConnections ? (
          <McpConnectionsPanel
            key={owner.user?.email}
            connections={mcpConnections}
            oauthConfigured={isMcpOAuthConfigured()}
          />
        ) : (
          <p role="alert" className="text-sm text-muted">
            Couldn’t load connected tools. Refresh this page to check them before making changes.
          </p>
        )}
      </section>
      <SavedPlacesPanel initial={savedPlaces} />
      {leaveTrip !== undefined && (leaveEnabled || leaveTrip) ? (
        <LeaveTripPanel
          initial={leaveTrip}
          setupEnabled={leaveEnabled}
          places={savedPlaces?.places ?? []}
          defaultZone={config.ASSISTANT_TIMEZONE}
        />
      ) : leaveEnabled ? (
        <p role="alert">Leave time settings could not be loaded.</p>
      ) : null}
      <HomeWeatherForm choice={homeWeather} />
      {householdCalendarSharing}
      {householdMailSharing}
      <NewsPanel profile={news} search={newsSearch} writable={newsSettingsWritesAllowed()} />
      {householdHandoff ? <HouseholdHandoffPanel initial={householdHandoff} /> : null}
      {schoolDeadlines !== undefined ? (
        <section className="grid gap-3">
          <SectionHeading title="School form reminders" />
          <p className="text-sm text-muted">
            Show verified school form deadlines in the Daily Briefing two days before they’re due.
          </p>
          <form action={setSchoolDeadlineSetting}>
            <button
              className={btn.outline}
              type="submit"
              name="schoolDeadlines"
              value={schoolDeadlines ? 'off' : 'on'}
            >
              {schoolDeadlines ? 'Turn off school form reminders' : 'Turn on school form reminders'}
            </button>
          </form>
        </section>
      ) : null}
      {weeklyRenewals !== undefined ? (
        <section className="grid gap-3">
          <SectionHeading title="Weekly renewal reminders" />
          <p className="text-sm text-muted">
            Use verified renewal emails in Weekly Review when a subscription renews three days
            later.
          </p>
          <form action={setWeeklyRenewalSetting}>
            <button
              className={btn.outline}
              type="submit"
              name="weeklyRenewals"
              value={weeklyRenewals ? 'off' : 'on'}
            >
              {weeklyRenewals
                ? 'Turn off weekly renewal reminders'
                : 'Turn on weekly renewal reminders'}
            </button>
          </form>
        </section>
      ) : null}
      <SleepWindowForm
        start={settings.notificationPrefs.sleepStart}
        end={settings.notificationPrefs.sleepEnd}
        windDown={settings.notificationPrefs.windDownEnabled}
        shortNight={settings.notificationPrefs.shortNightEnabled}
        timezone={settings.agent.timezone}
      />
      {(authMode === 'passkey' || authMode === 'google') && readyG2FirestoreActivation(config) ? (
        <DerivedHealthPanel />
      ) : null}
      <StandingApprovals policies={standingPolicies} />
    </PageShell>
  );
}
