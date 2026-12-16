import {
  detectFutureWatchIntent,
  namedWatchCancellation,
  normalizeWatchTopic,
} from '@assistant/core/workflow/owner-intent';
import { createPostgresWatchRepository } from '@assistant/db';
import type { CommittedEmailImportance, WatchRepository } from '@assistant/persistence';
import { z } from 'zod';
import { validateWebUrl } from './builtin/index.js';
import type { ToolRegistry } from './registry.js';
import type { AssistantTool, ToolFlags } from './types.js';
import {
  describeWebWatch,
  parseWebWatchMatch,
  WEB_WATCH_MODES,
  type WebWatchMatch,
} from './web-watches.js';

const MAX_WATCH_DAYS = 90;
const DEFAULT_WATCH_DAYS = 30;
const MAX_FIRES_CAP = 1000;
const MIN_WEB_POLL_MINUTES = 15;
const DEFAULT_WEB_POLL_MINUTES = 60;
const MAX_WEB_POLL_MINUTES = 24 * 60;

/**
 * The stored `match` shape for an email watch, and the single source of truth
 * for how a message is matched. Parsing is idempotent: senders are lowercased
 * and deduped, so re-parsing a stored row is stable.
 */
export const emailWatchMatchSchema = z.object({
  expectedSenderEmails: z
    .array(z.string().trim().toLowerCase().email())
    .min(1)
    .max(10)
    .transform((values) => [...new Set(values)]),
  keywords: z
    .array(z.string().trim().min(1).max(100))
    .max(10)
    .optional()
    .transform((values) =>
      values?.length ? [...new Set(values.map((value) => value.toLowerCase()))] : undefined,
    ),
});

export type EmailWatchMatch = z.infer<typeof emailWatchMatchSchema>;

const topicWatchMatchSchema = z.object({
  mode: z.literal('topic'),
  topic: z.string().trim().min(3).max(100),
});

const importanceRule = { mode: 'importance', minImportance: 4, actionableOnly: true } as const;
const importanceWatchMatchSchema = z.object({
  mode: z.literal(importanceRule.mode),
  minImportance: z.literal(importanceRule.minImportance),
  actionableOnly: z.literal(importanceRule.actionableOnly),
});
const importanceSummary = 'Authenticated email that needs your action soon or today';
const importanceName = 'important inbox';

export interface EmailWatchCandidate {
  from: string;
  subject: string;
  body: string;
  committedImportance?: CommittedEmailImportance;
}

/**
 * Compare already authenticated mail against the saved phrase or sender rule.
 * Topic and sender matching use the subject/body as plain text.
 */
export function emailWatchMatches(match: unknown, input: EmailWatchCandidate): boolean {
  const mode = (match as { mode?: unknown } | null)?.mode;
  if (mode === 'importance') {
    const triage = input.committedImportance;
    return (
      importanceWatchMatchSchema.safeParse(match).success &&
      triage?.actionable === true &&
      (triage.score === 4 || triage.score === 5)
    );
  }
  if (mode === 'topic') {
    const parsed = topicWatchMatchSchema.safeParse(match);
    if (!parsed.success) return false;
    const phrase = normalizeWatchTopic(parsed.data.topic).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`, 'u');
    return [input.subject, input.body].some((value) => pattern.test(normalizeWatchTopic(value)));
  }
  const parsed = emailWatchMatchSchema.safeParse(match);
  if (!parsed.success) return false;
  const from = input.from.trim().toLowerCase();
  if (!from || !parsed.data.expectedSenderEmails.includes(from)) return false;
  const { keywords } = parsed.data;
  if (keywords?.length) {
    const haystack = `${input.subject}\n${input.body}`.toLowerCase();
    if (!keywords.some((keyword) => haystack.includes(keyword))) return false;
  }
  return true;
}

const createSchema = z
  .object({
    mode: z.enum(['sender', 'topic', 'importance']).optional(),
    topic: topicWatchMatchSchema.shape.topic.optional(),
    name: z.string().trim().min(1).max(120),
    expectedSenderEmails: z
      .array(z.string().trim().toLowerCase().email())
      .min(1)
      .max(10)
      .optional()
      .transform((values) => (values ? [...new Set(values)] : undefined)),
    keywords: z
      .array(z.string().trim().min(1).max(100))
      .max(10)
      .optional()
      .transform((values) =>
        values?.length ? [...new Set(values.map((value) => value.toLowerCase()))] : undefined,
      ),
    /**
     * notify (default): ping the owner when matching mail arrives. suggest: also
     * draft a one-tap next step from the message. Neither tier takes an outward
     * action on its own — accepting a suggestion runs the normal approval path.
     */
    tier: z.enum(['notify', 'suggest']).default('notify'),
    expiresInDays: z.number().int().min(1).max(MAX_WATCH_DAYS).default(DEFAULT_WATCH_DAYS),
    maxFires: z.number().int().min(1).max(MAX_FIRES_CAP).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.mode === 'importance') {
      if (value.topic || value.expectedSenderEmails || value.keywords || value.tier === 'suggest') {
        ctx.addIssue({
          code: 'custom',
          message: 'Importance mode uses the saved triage rule and the notify tier.',
        });
      }
    } else if (value.mode === 'topic') {
      if (
        !value.topic ||
        value.expectedSenderEmails ||
        value.keywords ||
        value.tier === 'suggest'
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Topic mode needs one topic, no sender or keyword filters, and the notify tier.',
        });
      }
    } else if (!value.expectedSenderEmails || value.topic) {
      ctx.addIssue({
        code: 'custom',
        message: 'Sender mode needs named senders. Use topic mode for a topic.',
      });
    }
  });

const createWebSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().url(),
    mode: z.enum(WEB_WATCH_MODES).default('change'),
    pattern: z.string().trim().min(1).max(200).optional(),
    intervalMinutes: z
      .number()
      .int()
      .min(MIN_WEB_POLL_MINUTES)
      .max(MAX_WEB_POLL_MINUTES)
      .default(DEFAULT_WEB_POLL_MINUTES),
    expiresInDays: z.number().int().min(1).max(MAX_WATCH_DAYS).default(DEFAULT_WATCH_DAYS),
    maxFires: z.number().int().min(1).max(MAX_FIRES_CAP).optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.mode === 'contains' || value.mode === 'absent') && !value.pattern) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `mode "${value.mode}" needs a pattern to look for`,
        path: ['pattern'],
      });
    }
  });

const listSchema = z.object({
  status: z.enum(['active', 'fired', 'expired', 'cancelled']).optional(),
});

const cancelSchema = z
  .object({
    watchId: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(120).optional(),
  })
  .refine(
    (value) => Boolean(value.watchId) !== Boolean(value.query),
    'Provide one watch ID or name query',
  );

function matchSummary(match: EmailWatchMatch): string {
  const senders = match.expectedSenderEmails.join(', ');
  return match.keywords?.length ? `${senders} (mentioning ${match.keywords.join(' / ')})` : senders;
}

function register<S extends z.ZodType, Out>(
  registry: ToolRegistry,
  tool: AssistantTool<S, Out>,
  flags: ToolFlags = {},
) {
  registry.register(tool as unknown as AssistantTool, flags);
}

/**
 * Anticipation-layer watchers (email + web; notify tier, plus the suggest
 * tier for email). Creating, listing, and cancelling a watch takes no outward
 * action, so all three are autonomous; they are private-owner tools and are
 * stripped from any external/untrusted task registry. A suggest-tier watch
 * only drafts an inert proposal from the trigger — accepting it runs the
 * normal approval path. See docs/anticipation-layer.md.
 */
export function registerWatchTools(
  registry: ToolRegistry,
  repository?: WatchRepository,
): ToolRegistry {
  const watchesFor = (ctx: { db: Parameters<typeof createPostgresWatchRepository>[0] }) =>
    repository ?? createPostgresWatchRepository(ctx.db);
  register(
    registry,
    {
      name: 'watch.create',
      description:
        'For an explicit request to watch for important incoming inbox mail, use mode importance with no topic, senders, or keywords. It uses the committed actionable score (4 or 5). For an explicit owner-selected inbox topic, use mode topic with the exact topic phrase, no sender or keyword arguments, and tier notify. Authenticated email matches the phrase in the subject or body. Otherwise watch the bot inbox for future email from specific senders and notify the owner when it arrives ("tell me if X emails me"). Only authenticated mail from the named senders fires it; optional keywords further narrow it to messages mentioning any of them. tier "notify" (default) pings the owner; tier "suggest" also drafts a one-tap next step from the message for the owner to accept or dismiss. Neither tier sends, replies, or takes any outward action by itself. Autonomous; no approval needed.',
      inputSchema: createSchema,
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (args, ctx) => {
        const expiresAt = new Date(ctx.now().getTime() + args.expiresInDays * 24 * 60 * 60_000);
        const intent =
          ctx.ownerIntent && detectFutureWatchIntent(ctx.ownerIntent.ownerAuthoredText);
        const ownerTopic = intent?.topic;
        const topicMode = args.mode === 'topic';
        const important = args.mode === 'importance';
        if (
          (important || intent?.importance) &&
          (!important ||
            !intent?.importance ||
            ctx.trust !== 'owner' ||
            ctx.tainted ||
            !ctx.conversationId ||
            !ctx.ownerIntent?.authorizedScopes.includes('watch_create'))
        )
          throw new Error(
            'Importance mode requires an explicit owner request for future inbox alerts',
          );
        if (ownerTopic && !topicMode)
          throw new Error('Use topic mode for this owner-selected inbox topic');
        if (
          topicMode &&
          (ctx.trust !== 'owner' ||
            ctx.tainted ||
            !ctx.conversationId ||
            !ctx.ownerIntent?.authorizedScopes.includes('watch_create') ||
            !ownerTopic ||
            !args.topic ||
            normalizeWatchTopic(ownerTopic) !== normalizeWatchTopic(args.topic))
        )
          throw new Error('Topic mode requires an exact owner-selected inbox topic');
        const senderMatch: EmailWatchMatch = {
          expectedSenderEmails: args.expectedSenderEmails ?? [],
          keywords: args.keywords,
        };
        const topic = topicMode ? ownerTopic : undefined;
        const match = important
          ? importanceRule
          : topic
            ? { mode: 'topic' as const, topic }
            : senderMatch;

        const record = await watchesFor(ctx).create({
          agentId: ctx.agentId,
          conversationId: ctx.conversationId,
          kind: 'email',
          tier: args.tier,
          name: important ? importanceName : (topic ?? args.name),
          match,
          maxFires: args.maxFires ?? null,
          expiresAt,
        });
        return {
          watchId: record.id,
          name: record.name,
          tier: record.tier,
          matching: important
            ? importanceSummary
            : topic
              ? `Email containing “${topic}”`
              : matchSummary(senderMatch),
          ...(important ? importanceRule : topic ? { mode: 'topic', topic } : {}),

          expectedSenderEmails: senderMatch.expectedSenderEmails,
          keywords: senderMatch.keywords ?? [],

          maxFires: record.maxFires,
          expiresAt: record.expiresAt.toISOString(),
          status: record.status,
          conversationId: record.conversationId,
        };
      },
    },
    { privateWrite: true },
  );

  register(
    registry,
    {
      name: 'watch.web',
      description:
        'Watch a public web page and notify the owner when it changes ("tell me if this page changes / mentions X / stops mentioning Y"). mode "change" fires on any change to the page text; "contains"/"absent" fire when a pattern first appears or disappears (give the pattern). The bot re-checks on an interval (minimum 15 minutes) until it expires. This only notifies the owner — it never logs in, submits forms, or takes any outward action. Autonomous; no approval needed.',
      inputSchema: createWebSchema,
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (args, ctx) => {
        const intent =
          ctx.ownerIntent && detectFutureWatchIntent(ctx.ownerIntent.ownerAuthoredText);
        if (intent?.topic || intent?.importance)
          throw new Error('The current owner requested an inbox watch');
        // Fail fast on a credentialed / non-http(s) / odd-port URL; the full
        // private-address guard re-runs on every poll inside fetchPublicWebPage.
        validateWebUrl(new URL(args.url));
        const now = ctx.now();
        const expiresAt = new Date(now.getTime() + args.expiresInDays * 24 * 60 * 60_000);
        const match: WebWatchMatch = { url: args.url, mode: args.mode, pattern: args.pattern };

        const record = await watchesFor(ctx).create({
          agentId: ctx.agentId,
          conversationId: ctx.conversationId,
          kind: 'web',
          tier: 'notify',
          name: args.name,
          match,
          maxFires: args.maxFires ?? null,
          // Poll on the next sweep; the poller reschedules by this interval.
          nextPollAt: now,
          pollIntervalSeconds: args.intervalMinutes * 60,
          state: {},
          expiresAt,
        });
        return {
          watchId: record.id,
          name: record.name,
          watching: describeWebWatch(match),
          url: match.url,
          mode: match.mode,
          pattern: match.pattern ?? null,
          intervalMinutes: args.intervalMinutes,
          maxFires: record.maxFires,
          expiresAt: record.expiresAt.toISOString(),
          status: record.status,
          conversationId: record.conversationId,
        };
      },
    },
    { privateWrite: true },
  );

  register(
    registry,
    {
      name: 'watch.list',
      description:
        "List the owner's watches — inbox watches (importance, owner topic or senders/keywords) and web watches (url/mode/pattern), with their fire count, last fire, expiry, and status. Use this before cancelling or explaining a watch.",
      inputSchema: listSchema,
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (args, ctx) => {
        const rows = await watchesFor(ctx).list(ctx.agentId, args.status, 100);
        return {
          watches: rows.map((row) => {
            const email = row.kind === 'email' ? emailWatchMatchSchema.safeParse(row.match) : null;
            const topic = row.kind === 'email' ? topicWatchMatchSchema.safeParse(row.match) : null;
            const web = row.kind === 'web' ? parseWebWatchMatch(row.match) : null;
            const important =
              row.kind === 'email' && importanceWatchMatchSchema.safeParse(row.match).success;
            const matching = important
              ? importanceSummary
              : topic?.success
                ? `Email containing “${topic.data.topic}”`
                : email?.success
                  ? matchSummary(email.data)
                  : web
                    ? describeWebWatch(web)
                    : '(unreadable match)';
            return {
              watchId: row.id,
              name: row.name,
              kind: row.kind,
              tier: row.tier,
              status: row.status,
              matching,
              expectedSenderEmails: email?.success ? email.data.expectedSenderEmails : [],
              keywords: email?.success ? (email.data.keywords ?? []) : [],
              url: web?.url ?? null,
              mode: important ? 'importance' : topic?.success ? 'topic' : (web?.mode ?? null),
              ...(important
                ? {
                    minImportance: importanceRule.minImportance,
                    actionableOnly: importanceRule.actionableOnly,
                  }
                : topic?.success
                  ? { topic: topic.data.topic }
                  : {}),

              conversationId: row.conversationId,
              pattern: web?.pattern ?? null,
              fireCount: row.fireCount,
              maxFires: row.maxFires,
              lastFiredAt: row.lastFiredAt?.toISOString() ?? null,
              expiresAt: row.expiresAt.toISOString(),
            };
          }),
        };
      },
    },
    { confidentialRead: true },
  );

  register(
    registry,
    {
      name: 'watch.cancel',
      description:
        'Cancel one active watch (inbox or web) so it stops notifying. A plain request to delete a named watch cancels it and retains the cancelled record. For a named owner request use query with the owner’s phrase. It is resolved against the saved active watches; ambiguous names make no change. Otherwise use its watch ID. Only an active watch can be cancelled; an already-expired, exhausted, or cancelled watch is reported as-is.',
      inputSchema: cancelSchema,
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (args, ctx) => {
        const repository = watchesFor(ctx);
        const literal = ctx.ownerIntent?.quotedWatchCancellationName;
        if (ctx.ownerIntent?.externalText && !literal) {
          throw new Error('Use a direct owner request to cancel a watch');
        }
        const explicitName =
          literal ?? (ctx.ownerIntent && namedWatchCancellation(ctx.ownerIntent.ownerAuthoredText));
        let watchId = args.watchId;
        let matchedName: string | undefined;
        if (args.query || explicitName) {
          if (
            ctx.trust !== 'owner' ||
            ctx.tainted ||
            !explicitName ||
            (args.query && normalizeWatchTopic(args.query) !== normalizeWatchTopic(explicitName))
          ) {
            throw new Error('Use the watch name in the current owner cancellation request');
          }
          const now = ctx.now();
          const rows = await repository.list(ctx.agentId, 'active', 100);
          if (rows.length >= 100) return { cancelled: false, reason: 'lookup_limit' };
          const active = rows.filter((row) => row.expiresAt > now);
          const query = normalizeWatchTopic(explicitName);
          const exact = active.filter(
            (row) => (!literal && row.id === query) || normalizeWatchTopic(row.name) === query,
          );
          // A quoted name selects that literal, never a longer or similarly named watch.
          const matches =
            literal || exact.length
              ? exact
              : active.filter((row) => ` ${normalizeWatchTopic(row.name)} `.includes(` ${query} `));
          if (matches.length > 1)
            return {
              cancelled: false,
              reason: 'ambiguous',
              query: explicitName,
              matches: matches.map((row) => ({ name: row.name, watchId: row.id })),
            };
          const target = matches[0];
          if (!target) {
            return { cancelled: false, reason: 'not_found', query: explicitName };
          }
          if (watchId && watchId !== target.id) {
            return { cancelled: false, reason: 'target_mismatch', query: explicitName };
          }
          watchId = target.id;
          matchedName = target.name;
        }
        if (!watchId) throw new Error('watch not found');
        const result = await repository.cancel(ctx.agentId, watchId, ctx.now());
        if (!result) throw new Error('watch not found');
        return {
          watchId,
          ...result,
          ...(matchedName ? { name: matchedName, query: explicitName } : {}),
        };
      },
    },
    { privateWrite: true },
  );

  return registry;
}
