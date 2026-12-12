import type { HouseholdSchoolAddonConfig } from '@assistant/application/household-school-gmail-addon';
import { loadConfig } from '@assistant/config';

export { householdMailRuntime } from './server';

export function householdSchoolAddonConfig(): HouseholdSchoolAddonConfig | null {
  const config = loadConfig();
  const clientId = config.GOOGLE_HOUSEHOLD_SCHOOL_ADDON_CLIENT_ID;
  const serviceAccount = config.GOOGLE_HOUSEHOLD_SCHOOL_ADDON_SERVICE_ACCOUNT;
  return /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/u.test(clientId) &&
    /^[a-z0-9_+.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/u.test(serviceAccount) &&
    ![
      config.AUTH_GOOGLE_ID,
      config.GOOGLE_OAUTH_CLIENT_ID,
      config.GOOGLE_HOUSEHOLD_MAIL_OAUTH_CLIENT_ID,
    ].includes(clientId)
    ? { clientId, serviceAccount }
    : null;
}
