import {
  calendarChangeDigestEnabled,
  householdCalendarProtectionEnabled,
} from '@assistant/config/google-calendar';
import { appendSignature, loadVoiceContext, rewriteInVoice } from '@assistant/core';
import type {
  ApplicationConfirmationRepository,
  ExecutionPersistence,
} from '@assistant/persistence';
import { readPhoneCalendars } from '@assistant/persistence';
import {
  GoogleClient,
  registerAccountAwareCalendarTools,
  registerApplicationTools,
  registerCalendarChangeHistoryTool,
  registerCalendarTools,
  registerDocsTools,
  registerDriveTools,
  registerGmailTools,
  registerSheetsTools,
  registerSlidesTools,
} from '@assistant/tools/modules/google';
import { drainEmailObservers } from '../email-observers.js';
import { defineModule, type ModuleHooks, type ModuleServices } from '../platform.js';
import {
  applicationConfirmationTaskHandlers,
  applicationPersistence,
  reapExpiredApplicationWatches,
} from './application-confirmations.js';
import { personalCalendarAccountResolver } from './calendar-connection.js';
import { googleDurableEmailObservers } from './durable-email-observers.js';
import { sweepEmailAttachmentCustodyCleanup } from './email-attachment-cleanup.js';
import { cardFromEmail } from './email-cards.js';
import { deliverEmailFinal } from './email-channel.js';
import {
  checkCurrentInvitationResponse,
  type EmailSyncDeps,
  MailboxSyncCoordinator,
  renewWatch,
  syncMailboxWithDistributedLock,
} from './email-sync.js';
import { googleMeta } from './meta.js';
import { emailIngestForwarded, emailObserverWorkerEnabled, gmailSyncEnabled } from './runtime.js';

/** Mail state and the owner's voice, from the persistence bundle of either driver. */
function emailPersistence(persistence: ExecutionPersistence) {
  const { emailSync, voiceContext } = persistence;
  if (!emailSync || !voiceContext)
    throw new Error('google: persistence has no mail or voice repository');
  return { emailSync, voiceContext };
}

/** The watch repository, resolved when a tool runs so a bundle without it still installs. */
function lazyApplications(persistence: ExecutionPersistence): ApplicationConfirmationRepository {
  return new Proxy({} as ApplicationConfirmationRepository, {
    get(_target, property) {
      if (property === 'kind') return 'application-confirmation-repository';
      const repository = persistence.applications;
      if (!repository) throw new Error('application confirmations need a persistence repository');
      const value = repository[property as keyof ApplicationConfirmationRepository];
      return typeof value === 'function' ? value.bind(repository) : value;
    },
  });
}

/**
 * A client with no credentials: `configured()` is false and every call is
 * refused. Declared as the module's `absent` value so the
 * composition root can hold a plain field and callers can query it freely.
 */
const unconfiguredGoogleClient = () =>
  new GoogleClient({ clientId: '', clientSecret: '', refreshToken: '' });

export const googleModule = defineModule<GoogleClient>({
  meta: googleMeta,
  absent: unconfiguredGoogleClient,
  create: ({ config, db, registry, router, workspace, persistence }) => {
    const client = new GoogleClient({
      clientId: config.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
      refreshToken: config.BOT_GOOGLE_REFRESH_TOKEN,
    });
    // The owner's own Gmail (`pnpm auth:owner-gmail`). Mailbox sync and the
    // Gmail read tools use it; drafts, sends and label changes stay in the
    // assistant's account.
    const ownerClient = config.OWNER_GMAIL_REFRESH_TOKEN
      ? new GoogleClient({
          clientId: config.GOOGLE_OAUTH_CLIENT_ID,
          clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
          refreshToken: config.OWNER_GMAIL_REFRESH_TOKEN,
        })
      : null;

    const syncDeps = (services: ModuleServices): EmailSyncDeps => ({
      config: services.config,
      db: services.db,
      persistence: services.persistence,
      router: services.router,
      workspace: services.workspace,
      googleClient: client,
      notifyOwner: services.ownerNotifier.notifyOwner,
      operationalReady: services.operationalReady,
      observeInboundEmail: async (event) => {
        for (const observe of services.emailObservers) {
          await observe(services, event).catch((err) =>
            console.error('inbound email observer failed', err),
          );
        }
      },
      durableEmailObservers: services.durableEmailObservers,
    });
    const ownerSyncDeps = (services: ModuleServices): EmailSyncDeps | undefined => {
      if (!ownerClient?.configured()) return undefined;
      const base = syncDeps(services);
      return {
        ...base,
        googleClient: ownerClient,
        // The owner's mail is owner-directed but written by its senders: the
        // forwarded-ingest trust policy, without forwarding.
        config: { ...base.config, EMAIL_INGEST_MODE: 'forwarded' },
        ownerMailbox: services.config.OWNER_EMAIL.trim().toLowerCase(),
      };
    };
    const confirmDeps = (services: ModuleServices) => ({
      persistence: applicationPersistence(services.persistence),
      notifyOwner: services.ownerNotifier.notifyOwner,
    });

    // Single-flight per runtime instance, not per module file: the coordinator
    // coalesces concurrent Pub/Sub pokes and scheduler ticks, and lives in this
    // closure so tests (and any second create()) get their own.
    let nextSyncDeps: EmailSyncDeps | undefined;
    let nextOwnerSyncDeps: EmailSyncDeps | undefined;
    const coordinator = new MailboxSyncCoordinator(async () => {
      if (!nextSyncDeps) throw new Error('mailbox sync dependencies unavailable');
      return syncMailboxWithDistributedLock(nextSyncDeps, nextOwnerSyncDeps);
    });
    const sync = (services: ModuleServices) => {
      nextSyncDeps = syncDeps(services);
      nextOwnerSyncDeps = ownerSyncDeps(services);
      // Observer rows are admitted atomically, but the worker remains paused
      // until every registered side effect has a fenced/idempotent delivery path.
      return coordinator.sync();
    };

    // Hooks exist on the unconfigured branch too: routes must answer (the
    // guards inside self-report), and sync no-ops on an unconfigured client —
    // exactly the behavior the agent had when these were hardcoded.
    const hooks: ModuleHooks = {
      // Bookings, tickets, deliveries and appointments in the owner's mail
      // become saved cards as they arrive (email-cards.ts).
      durableEmailObservers: googleDurableEmailObservers(
        client,
        ownerClient
          ? { client: ownerClient, address: config.OWNER_EMAIL.trim().toLowerCase() }
          : undefined,
      ),
      emailObservers: [
        async (services, event) => {
          if (!services.config.GENERATIVE_CARDS_ENABLED) return;
          await cardFromEmail(
            {
              router: services.router,
              generatedCards: services.persistence.generatedCards,
              notifications: services.persistence.notifications,
              notifyOwner: services.ownerNotifier.notifyOwner,
            },
            { ...event, now: event.now ?? new Date() },
          );
        },
      ],
      webhooks: [
        {
          path: '/gmail/pubsub',
          handler: async (services) => {
            if (!gmailSyncEnabled(services.config)) {
              return { status: 200, json: { skipped: true, reason: 'gmail sync disabled' } };
            }
            // The push payload is only a poke — history.list is the source of
            // truth. Acknowledge only after the durable history cursor
            // advances; Pub/Sub retries a non-2xx, so a crash loses no poke.
            try {
              await sync(services);
            } catch (error) {
              if (!gmailSyncEnabled(services.config)) {
                return { status: 200, json: { skipped: true, reason: 'gmail sync disabled' } };
              }
              console.error('pubsub-triggered sync failed', error);
              return { status: 503, json: { error: 'mailbox sync failed' } };
            }
            return { status: 200, json: { ok: true } };
          },
        },
      ],
      internalRoutes: [
        {
          path: '/gmail/watch',
          handler: async (services) => {
            if (!gmailSyncEnabled(services.config)) {
              return { status: 200, json: { skipped: true, reason: 'gmail sync disabled' } };
            }
            if (!services.config.GMAIL_PUBSUB_TOPIC) {
              return {
                status: 501,
                json: {
                  error:
                    'GMAIL_PUBSUB_TOPIC not set — local dev uses polling; push arrives with deploy',
                },
              };
            }
            const expiration = await renewWatch(
              syncDeps(services),
              services.config.GMAIL_PUBSUB_TOPIC,
            );
            const owner = ownerSyncDeps(services);
            let ownerExpiration: string | null = null;
            if (owner) {
              try {
                ownerExpiration = (
                  await renewWatch(owner, services.config.GMAIL_PUBSUB_TOPIC)
                ).toISOString();
              } catch (error) {
                // The assistant's watch is renewed; the owner's retries tomorrow
                // and the minute scheduler keeps the owner's mail current.
                console.error('owner Gmail watch renewal failed', error);
              }
            }
            return {
              status: 200,
              json: {
                renewed: true,
                expiration: expiration.toISOString(),
                ...(owner ? { ownerExpiration } : {}),
              },
            };
          },
        },
        {
          path: '/gmail/sync',
          handler: async (services) => {
            if (!gmailSyncEnabled(services.config)) {
              return {
                status: 200,
                json: { skipped: true, reason: 'gmail sync disabled by module or setting' },
              };
            }
            return { status: 200, json: await sync(services) };
          },
        },
      ],
      // Local fallback cadence (~30s against the 2s tick); prod uses Pub/Sub
      // push plus the every-minute scheduler job above.
      ticks: [
        {
          name: 'email-sync',
          everyTicks: 15,
          // Sync state, the mailbox lock, and ingest go through persistence.
          portable: true,
          run: async (services) => {
            if (
              !(client.configured() || ownerClient?.configured()) ||
              !gmailSyncEnabled(services.config)
            )
              return;
            await sync(services);
          },
        },
      ],
      sweepSteps: [
        {
          name: 'drainEmailObserverWork',
          reportKey: 'emailObserverWorkClaimed',
          portable: true,
          run: async (services) => {
            if (!emailObserverWorkerEnabled(services.config) || !client.configured()) return 0;
            const emailSync = services.persistence.emailSync;
            if (!emailSync) throw new Error('email observer persistence is unavailable');
            const mailbox = await emailSync.mailbox();
            const result = await drainEmailObservers(services, mailbox.agentId, {
              limit: 20,
              shouldContinue: () =>
                emailObserverWorkerEnabled(services.config) && client.configured(),
            });
            return result.claimed;
          },
        },
        {
          name: 'sweepEmailAttachmentCustodyCleanup',
          portable: true,
          run: async (services) => {
            const emailSync = services.persistence.emailSync;
            if (!emailSync) return 0;
            const mailbox = await emailSync.mailbox();
            return sweepEmailAttachmentCustodyCleanup(
              services.persistence.emailAttachmentCustody,
              services.workspace.emailAttachmentCustody,
              mailbox.agentId,
            );
          },
        },
        {
          name: 'reapExpiredApplicationWatches',
          // Preserves the /internal/sweep response key from the hardcoded era.
          reportKey: 'expiredWatches',
          portable: true,
          run: (services) => reapExpiredApplicationWatches(confirmDeps(services)),
        },
      ],
      taskHandlers: applicationConfirmationTaskHandlers,
      channel: {
        name: 'email',
        assertDeliverable: (task) => {
          if (task.type === 'email_triage' && task.trust === 'owner' && !client.configured()) {
            throw new Error('email final delivery is not configured');
          }
        },
        deliverFinal: async (services, task, text, attemptId) => {
          return deliverEmailFinal(
            { persistence: emailPersistence(services.persistence), googleClient: client },
            task,
            text,
            attemptId,
          );
        },
        deliverApprovalNotice: async (services, task, text) => {
          await deliverEmailFinal(
            { persistence: emailPersistence(services.persistence), googleClient: client },
            task,
            text,
          );
        },
      },
    };

    const readDigest = persistence.googleCalendarConnection?.readCalendarDigest;
    if (calendarChangeDigestEnabled(config) && readDigest) {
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
        { readOnly: !client.configured(), personalCreate: true },
      );
    }
    if (!client.configured()) {
      console.warn('google module enabled but unavailable — run pnpm auth:bot');
      return { exports: client, hooks };
    }

    const prepareOutbound = async (
      text: string,
      register: 'email_casual' | 'email_professional',
      options?: { omitSignature: boolean },
    ) => {
      const voice = await loadVoiceContext(persistence.voiceContext ?? db, router, register, text);
      const result = await rewriteInVoice(router, { draft: text, register, context: voice });
      return {
        text: options?.omitSignature ? result.text : appendSignature(result.text, voice.signature),
        flagged: result.flagged,
      };
    };

    registerGmailTools(registry, {
      client,
      ...(ownerClient ? { ownerClient } : {}),
      botEmail: config.ASSISTANT_EMAIL,
      ownerEmail: config.OWNER_EMAIL,
      botName: config.ASSISTANT_NAME,
      workspace,
      prepareOutbound,
      invitationRsvpEnabled: () => gmailSyncEnabled(config) && !emailIngestForwarded(config),
      invitationResponse: (input) =>
        checkCurrentInvitationResponse({ config, persistence, googleClient: client }, input),
    });
    if (!personalAccount)
      registerCalendarTools(registry, {
        client,
        botEmail: config.ASSISTANT_EMAIL,
        ownerEmail: config.OWNER_EMAIL,
        verifiedOwnedOnly: householdCalendarProtectionEnabled(config),
        phoneCalendars: (agentId) => readPhoneCalendars(persistence.toolExecution, agentId),
      });
    registerDocsTools(registry, {
      client,
      botEmail: config.ASSISTANT_EMAIL,
      ownerEmail: config.OWNER_EMAIL,
    });
    registerDriveTools(registry, {
      client,
      workspace,
      botEmail: config.ASSISTANT_EMAIL,
      ownerEmail: config.OWNER_EMAIL,
      catalog: persistence.documentCatalog ?? db,
    });
    registerSheetsTools(registry, {
      client,
      botEmail: config.ASSISTANT_EMAIL,
      ownerEmail: config.OWNER_EMAIL,
    });
    registerSlidesTools(registry, {
      client,
      botEmail: config.ASSISTANT_EMAIL,
      ownerEmail: config.OWNER_EMAIL,
    });
    registerApplicationTools(registry, {
      client,
      // Resolved per call so a bundle without the repository still installs.
      applications: lazyApplications(persistence),
      tasks: persistence.tasks,
    });
    return { exports: client, hooks };
  },
});
