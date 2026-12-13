import {
  calendarChangeDigestEnabled,
  householdCalendarProtectionEnabled,
} from '@assistant/config/google-calendar';
import { isModuleEnabled } from '@assistant/config/modules';
import { readPhoneCalendars } from '@assistant/persistence';
import {
  GoogleClient,
  registerAccountAwareCalendarTools,
  registerCalendarChangeHistoryTool,
  registerCalendarReadTools,
} from '@assistant/tools/modules/google';
import { defineModule } from '../platform.js';
import { personalCalendarAccountResolver } from './calendar-connection.js';
import { calendarMeta } from './calendar-meta.js';

/** Current Calendar reads use Google OAuth; saved change history uses the persistence port. */
export const calendarModule = defineModule<GoogleClient>({
  meta: calendarMeta,
  absent: () => new GoogleClient({ clientId: '', clientSecret: '', refreshToken: '' }),
  create: ({ config, registry, persistence }) => {
    const client = new GoogleClient({
      clientId: config.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
      refreshToken: config.BOT_GOOGLE_REFRESH_TOKEN,
    });
    if (isModuleEnabled(config, 'google')) {
      // The full Workspace module owns Calendar registration in combined
      // profiles, independent of module composition order.
      return { exports: client };
    }
    const readDigest = calendarChangeDigestEnabled(config)
      ? persistence?.googleCalendarConnection?.readCalendarDigest
      : undefined;
    if (readDigest) {
      registerCalendarChangeHistoryTool(registry, readDigest);
    }
    const personalAccount = personalCalendarAccountResolver(config, persistence);
    if (personalAccount) {
      registerAccountAwareCalendarTools(
        registry,
        {
          client,
          botEmail: config.ASSISTANT_EMAIL,
          ownerEmail: config.OWNER_EMAIL,
          googleAvailable: client.configured(),
          verifiedOwnedOnly: householdCalendarProtectionEnabled(config),
          phoneCalendars: (agentId) => readPhoneCalendars(persistence.toolExecution, agentId),
          personalAccount,
          creationExecution: persistence.toolExecution,
        },
        { readOnly: true, personalCreate: true },
      );
    } else if (!client.configured()) {
      console.warn('calendar module enabled but unavailable — configure Google OAuth credentials');
    } else {
      registerCalendarReadTools(registry, {
        client,
        botEmail: config.ASSISTANT_EMAIL,
        ownerEmail: config.OWNER_EMAIL,
        verifiedOwnedOnly: householdCalendarProtectionEnabled(config),
        phoneCalendars: (agentId) => readPhoneCalendars(persistence.toolExecution, agentId),
      });
    }
    return { exports: client };
  },
});
