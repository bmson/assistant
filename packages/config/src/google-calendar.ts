import type { Config } from './index.js';

export type GoogleCalendarOAuthConfig = {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
};
export function googleOnCallRotaReady(
  config: Pick<
    Config,
    | 'GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED'
    | 'GOOGLE_ON_CALL_ROTA_COMPATIBILITY_CONFIRMED'
    | 'GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED'
    | 'RESTORE_REHEARSAL'
    | 'ASSISTANT_RELEASE_WRITES_PAUSED'
  >,
  mode = process.env.NODE_ENV,
): boolean {
  return (
    config.GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED &&
    config.GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED &&
    !config.RESTORE_REHEARSAL &&
    !config.ASSISTANT_RELEASE_WRITES_PAUSED &&
    (mode === 'development' ||
      mode === 'test' ||
      (mode === 'production' && config.GOOGLE_ON_CALL_ROTA_COMPATIBILITY_CONFIRMED))
  );
}
export function googleHouseholdExtendedPurposesReady(
  config: Pick<
    Config,
    | 'GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED'
    | 'GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_COMPATIBILITY_CONFIRMED'
  >,
  mode = process.env.NODE_ENV,
): boolean {
  return (
    config.GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED &&
    (mode === 'development' ||
      mode === 'test' ||
      (mode === 'production' && config.GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_COMPATIBILITY_CONFIRMED))
  );
}

/** The local preview and its legacy read exclusions must move together. */
export function householdCalendarProtectionEnabled(
  config: Pick<Config, 'GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED'>,
  mode = process.env.NODE_ENV,
) {
  return mode !== 'production' && config.GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED;
}

export function householdCalendarAuthority(
  config: Pick<
    Config,
    | 'PERSISTENCE_DRIVER'
    | 'ASSISTANT_WORKSPACE_ID'
    | 'GCP_PROJECT'
    | 'FIRESTORE_DATABASE_ID'
    | 'GOOGLE_HOUSEHOLD_CONSENT_EPOCH'
  >,
) {
  return JSON.stringify([
    config.ASSISTANT_WORKSPACE_ID,
    config.PERSISTENCE_DRIVER,
    config.GOOGLE_HOUSEHOLD_CONSENT_EPOCH,
    ...(config.PERSISTENCE_DRIVER === 'firestore'
      ? [config.GCP_PROJECT, config.FIRESTORE_DATABASE_ID]
      : []),
  ]);
}

export function googleCalendarOAuthConfig(
  config: Pick<
    Config,
    | 'ASSISTANT_MODULES'
    | 'GOOGLE_OAUTH_CLIENT_ID'
    | 'GOOGLE_OAUTH_CLIENT_SECRET'
    | 'GOOGLE_CALENDAR_OAUTH_CALLBACK_URL'
    | 'MCP_ENC_KEY'
  > &
    Partial<Pick<Config, 'AUTH_GOOGLE_ID' | 'AUTH_GOOGLE_SECRET'>>,
): GoogleCalendarOAuthConfig | null {
  // Select a complete pair; never combine a dashboard client with a Workspace secret.
  const pair =
    config.GOOGLE_OAUTH_CLIENT_ID && config.GOOGLE_OAUTH_CLIENT_SECRET
      ? { clientId: config.GOOGLE_OAUTH_CLIENT_ID, clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET }
      : config.AUTH_GOOGLE_ID && config.AUTH_GOOGLE_SECRET
        ? { clientId: config.AUTH_GOOGLE_ID, clientSecret: config.AUTH_GOOGLE_SECRET }
        : null;
  if (
    !config.ASSISTANT_MODULES.some((module) => module === 'google' || module === 'calendar') ||
    !pair ||
    !/^[a-f0-9]{64}$/i.test(config.MCP_ENC_KEY)
  )
    return null;
  try {
    const url = new URL(config.GOOGLE_CALENDAR_OAUTH_CALLBACK_URL);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/api/oauth/google-calendar/callback'
    )
      return null;
    return {
      ...pair,
      callbackUrl: url.href,
    };
  } catch {
    return null;
  }
}

/** D2 is qualified on isolated local stores before a separate release decision. */
export function calendarChangeDigestEnabled(
  config: Pick<
    Config,
    | 'CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED'
    | 'RESTORE_REHEARSAL'
    | 'ASSISTANT_RELEASE_WRITES_PAUSED'
  >,
  mode = process.env.NODE_ENV,
) {
  return (
    (mode === 'test' || mode === 'development') &&
    config.CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED &&
    !config.RESTORE_REHEARSAL &&
    !config.ASSISTANT_RELEASE_WRITES_PAUSED
  );
}
