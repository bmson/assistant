import type { Config } from '@assistant/config';
import type { EmailSyncLease } from '@assistant/persistence';
import { describe, expect, it, vi } from 'vitest';
import { type EmailSyncDeps, renewWatch, syncMailboxWithDistributedLock } from './email-sync.js';

const ASSISTANT = 'assistant@example.com';
const OWNER = 'owner@example.com';

type Api = (url: string, init?: RequestInit) => Promise<unknown>;

function fixture(options: {
  assistantApi?: Api;
  ownerApi: Api;
  state?: Record<string, { lastHistoryId: bigint; cursor: null } | null>;
}) {
  const emailSync = {
    withLock: vi.fn(async <T>(run: (lease: EmailSyncLease) => Promise<T>) => {
      const lease = {
        holder: 'test-holder',
        generation: 1,
        renew: vi.fn(async () => {}),
        assertCurrent: vi.fn(async () => {}),
      };
      return { value: await run(lease) };
    }),
    mailbox: vi.fn(async () => ({ agentId: 'agent-1', name: 'Assistant', email: ASSISTANT })),
    syncState: vi.fn(async (mailbox: string) => options.state?.[mailbox] ?? null),
    contactTrust: vi.fn(async () => []),
    raiseBaseline: vi.fn(async () => {}),
    saveCursor: vi.fn(async () => {}),
    completeDrain: vi.fn(async () => {}),
    setWatchExpiration: vi.fn(async () => {}),
    replyThread: vi.fn(async () => null),
    listRecoverableDirectIngests: vi.fn(async () => []),
    markDirectIngestRecoveryUnavailable: vi.fn(async () => true),
  };
  const config = {
    ASSISTANT_MODULES: ['google'],
    GMAIL_SYNC_ENABLED: 'true',
    EMAIL_INGEST_MODE: 'direct',
  } as unknown as Config;
  const assistantApi = vi.fn(options.assistantApi ?? (async () => ({ historyId: '42' })));
  const ownerApi = vi.fn(options.ownerApi);
  const deps = {
    config,
    persistence: { emailSync },
    googleClient: { configured: () => true, api: assistantApi },
  } as unknown as EmailSyncDeps;
  // Mirrors the Google module's owner deps: forwarded trust, owner client, owner key.
  const ownerDeps = {
    ...deps,
    config: { ...config, EMAIL_INGEST_MODE: 'forwarded' } as Config,
    googleClient: { configured: () => true, api: ownerApi },
    ownerMailbox: OWNER,
  } as unknown as EmailSyncDeps;
  return { deps, ownerDeps, emailSync, assistantApi, ownerApi };
}

describe('owner mailbox sync', () => {
  it('keeps a separate baseline for the owner mailbox under the owner address', async () => {
    const { deps, ownerDeps, emailSync } = fixture({
      ownerApi: async () => ({ historyId: '900', emailAddress: 'Owner@Example.com' }),
    });

    await expect(syncMailboxWithDistributedLock(deps, ownerDeps)).resolves.toEqual({
      processed: 0,
    });

    expect(emailSync.withLock).toHaveBeenCalledTimes(1);
    expect(emailSync.raiseBaseline).toHaveBeenCalledWith(ASSISTANT, 42n, expect.anything());
    expect(emailSync.raiseBaseline).toHaveBeenCalledWith(OWNER, 900n, expect.anything());
  });

  it('refuses a grant for another account and still syncs the assistant mailbox', async () => {
    const { deps, ownerDeps, emailSync } = fixture({
      ownerApi: async () => ({ historyId: '900', emailAddress: 'someone-else@example.com' }),
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(syncMailboxWithDistributedLock(deps, ownerDeps)).resolves.toEqual({
      processed: 0,
      ownerFailed: true,
    });

    expect(emailSync.raiseBaseline).toHaveBeenCalledTimes(1);
    expect(emailSync.raiseBaseline).toHaveBeenCalledWith(ASSISTANT, 42n, expect.anything());
    expect(emailSync.saveCursor).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not fail the push when the owner grant is revoked', async () => {
    const { deps, ownerDeps, emailSync } = fixture({
      ownerApi: async () => {
        throw Object.assign(new Error('invalid_grant'), { status: 400 });
      },
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(syncMailboxWithDistributedLock(deps, ownerDeps)).resolves.toEqual({
      processed: 0,
      ownerFailed: true,
    });
    expect(emailSync.raiseBaseline).toHaveBeenCalledWith(ASSISTANT, 42n, expect.anything());
    error.mockRestore();
  });

  it('drains only Inbox history for the owner and completes under the owner address', async () => {
    const urls: string[] = [];
    const { deps, ownerDeps, emailSync } = fixture({
      state: {
        [ASSISTANT]: null,
        [OWNER]: { lastHistoryId: 100n, cursor: null },
      },
      ownerApi: async (url) => {
        urls.push(url);
        if (url.endsWith('/profile')) return { historyId: '150', emailAddress: OWNER };
        return { history: [] };
      },
    });

    await syncMailboxWithDistributedLock(deps, ownerDeps);

    const history = new URL(urls.find((url) => url.includes('/history')) ?? '');
    expect(history.searchParams.get('startHistoryId')).toBe('100');
    expect(history.searchParams.get('labelId')).toBe('INBOX');
    expect(emailSync.saveCursor).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({ mode: 'history', targetHistoryId: '150' }),
      expect.anything(),
    );
    expect(emailSync.completeDrain).toHaveBeenCalledWith(OWNER, 150n, expect.anything());
  });

  it('watches the owner Inbox and records the expiration under the owner address', async () => {
    const expiration = Date.parse('2026-12-18T04:00:00Z');
    const { ownerDeps, emailSync, ownerApi } = fixture({
      ownerApi: async () => ({ historyId: '150', expiration: String(expiration) }),
    });

    await expect(renewWatch(ownerDeps, 'projects/demo/topics/gmail-events')).resolves.toEqual(
      new Date(expiration),
    );

    const [, init] = ownerApi.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      topicName: 'projects/demo/topics/gmail-events',
      labelIds: ['INBOX'],
      labelFilterBehavior: 'INCLUDE',
    });
    expect(emailSync.setWatchExpiration).toHaveBeenCalledWith(OWNER, new Date(expiration));
  });
});
