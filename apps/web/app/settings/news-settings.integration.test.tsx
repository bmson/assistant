import { randomUUID } from 'node:crypto';
import { renderToReadableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import {
  article,
  endpoint,
  feedResponse,
  origin,
  otherFeed,
  qualifyScheduledNews,
  rss,
} from './news-scheduled.fixture';

const fixture = vi.hoisted(() => ({
  session: null as { user: { email: string } } | null,
  cookie: undefined as string | undefined,
  get: vi.fn(),
  omitFeeds: false,
}));

vi.mock('next-auth', () => ({ default: () => ({ auth: async () => fixture.session }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000' }),
  cookies: async () => ({
    get: (name: string) =>
      name === 'assistant-owner' && fixture.cookie ? { value: fixture.cookie } : undefined,
  }),
}));
vi.mock('@assistant/core/public-web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@assistant/core/public-web')>()),
  fetchPublicWebResponse: fixture.get,
}));

const email = 'news-fixture@example.test';
const secret = 'synthetic-news-authority-key-for-test';
const emulator = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !emulator)(
    `runs signed-in News Settings and scheduled briefing in ${driver}`,
    async () => {
      vi.resetModules();
      // Refresh both the declaration and its module identities for each driver.
      vi.doMock(import('../../../../assistant.config.js'), async (importOriginal) => {
        const { default: composition } = await importOriginal();
        return {
          default: {
            get modules() {
              return fixture.omitFeeds
                ? composition.modules.filter((module) => module.meta.name !== 'feeds')
                : composition.modules;
            },
          },
        };
      });
      fixture.get.mockReset();
      fixture.omitFeeds = false;
      fixture.session = null;
      fixture.cookie = undefined;
      const installationId = `b7-fixture-${randomUUID()}`;
      const fixtureOwnerId = randomUUID();
      const databaseId = `b7-${randomUUID()}`;
      for (const [key, value] of Object.entries({
        PERSISTENCE_DRIVER: driver,
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: installationId,
        FIRESTORE_AGENT_ID: fixtureOwnerId,
        FIRESTORE_DATABASE_ID: databaseId,
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"vertex","model":"fixture-embed","dimensions":768,"revision":"fixture-v1"}',
        LLM_PROVIDER: 'vertex',
        ASSISTANT_MODULES: 'all',
        QUEUE_DRIVER: 'inert',
        OWNER_AUTH_MODE: driver === 'firestore' ? 'passkey' : 'google',
        OWNER_EMAIL: email,
        AUTH_SECRET: secret,
        AUTH_URL: origin,
        AUTH_GOOGLE_ID: 'synthetic-google-client',
        AUTH_DEV_BYPASS: 'false',
        AUTH_LOCALHOST_BYPASS: 'false',
        ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
        POSTGRES_SOURCE_WRITES_FENCED: 'false',
      }))
        vi.stubEnv(key, value);
      const { resetConfigForTest } = await import('@assistant/config');
      resetConfigForTest();
      const now = new Date();
      const { getDb, getFirestoreInstallationStore } = await import('@/lib/server');
      const { approvals, notificationOutbox } = await import('@assistant/db/schema');
      const { assertPostgresInstallationOwner, createPostgresNewsProfileRepository } = await import(
        '@assistant/db'
      );
      const { createFirestoreNewsProfileRepository } = await import('@assistant/firestore');
      const { signToken } = await import('@/lib/owner-auth/tokens');
      const { changeNewsSettings } = await import('./news-actions');
      const { default: SettingsPage } = await import('./page');
      const { NewsPreview } = await import('./news-panel');
      const { newsSettingsService, readSavedNewsFeed } = await import('@/lib/server');
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const db = driver === 'postgres' ? getDb() : null;
      const agentId = db ? await assertPostgresInstallationOwner(db) : fixtureOwnerId;
      const repository = db
        ? createPostgresNewsProfileRepository(db)
        : store && createFirestoreNewsProfileRepository(store);
      if (!repository) throw new Error('Fixture database unavailable');
      const profileRepository = repository;
      async function sideEffects() {
        if (db) {
          return [
            (await db.select({ id: approvals.id }).from(approvals)).length,
            (await db.select({ id: notificationOutbox.id }).from(notificationOutbox)).length,
          ];
        }
        if (!store) throw new Error('Fixture Firestore unavailable');
        return [
          (await store.collection('approvals').get()).size,
          (await store.collection('notificationOutbox').get()).size,
        ];
      }
      const page = async () =>
        new Response(await renderToReadableStream(await SettingsPage())).text();
      function act(command: string, revision?: string | null, fields: Record<string, string> = {}) {
        const form = new FormData();
        form.set('command', command);
        if (revision) form.set('revision', revision);
        for (const [key, value] of Object.entries(fields)) form.set(key, value);
        return changeNewsSettings(null, form);
      }
      async function savedRevision() {
        const profile = await profileRepository.read(agentId);
        if (!profile) throw new Error('Settings did not save a news profile');
        return profile.revision;
      }
      function authenticate(generation = 3) {
        if (!store) {
          fixture.session = { user: { email } };
          return;
        }
        const authTime = Date.now();
        const claims = {
          sid: randomUUID(),
          gen: generation,
          iat: Math.floor(authTime / 1000),
          exp: Math.floor(authTime / 1000) + 3600,
        };
        fixture.cookie = signToken(secret, 'owner-session-v1', claims);
      }
      try {
        if (store) {
          await store.doc('agents', agentId).set({
            id: agentId,
            email,
            name: 'Fixture assistant',
            timezone: 'UTC',
            locale: 'en-US',
            signature: '',
            workspacePrefix: 'fixture',
            createdAt: now,
            updatedAt: now,
          });
          await store.doc('ownerAuth', 'state').set({ claimedAt: now, sessionGeneration: 3 });
        }

        await expect(act('save', null, { topics: 'Untrusted', feedUrl: endpoint })).rejects.toThrow(
          'NEXT_REDIRECT',
        );
        expect(await profileRepository.read(agentId)).toBeNull();
        authenticate();
        const blank = await page();
        expect(blank).toContain('Save news settings');
        expect(blank).not.toContain('Preview matching stories');
        expect(await (await newsSettingsService()).view()).toMatchObject({
          topics: [],
          places: [],
          feedUrl: null,
          revision: null,
          enabled: false,
        });
        expect(fixture.get).not.toHaveBeenCalled();
        const initialEffects = await sideEffects();

        const fields = { topics: 'Robotics\nGardens', places: 'Harbor Vale', feedUrl: endpoint };
        expect(await act('save', null, fields)).toEqual({ message: 'News settings saved.' });
        const saved = await savedRevision();
        authenticate();
        const reopened = await page();
        for (const value of ['Robotics', 'Gardens', 'Harbor Vale', endpoint, 'Enable reads']) {
          expect(reopened).toContain(value);
        }
        expect(await act('read', saved)).toMatchObject({
          message: expect.stringContaining('no longer enabled'),
        });
        expect(fixture.get).not.toHaveBeenCalled();

        await act('enable', saved);
        let active = await savedRevision();
        const activePage = await page();
        for (const label of ['Preview matching stories', 'Mute whole feed', 'More like this']) {
          expect(activePage).toContain(label);
        }
        expect(activePage).toContain(active);
        expect(activePage).toContain('Reads are enabled for this feed.');
        fixture.omitFeeds = true;
        fixture.get.mockResolvedValueOnce(feedResponse());
        const omittedRead = await act('read', active);
        expect(fixture.get).not.toHaveBeenCalled();
        fixture.get.mockReset();
        expect(omittedRead).toEqual({ message: 'The feeds module is disabled.' });
        expect(await page()).toContain('The feeds module is disabled.');
        expect(await (await newsSettingsService()).view()).toMatchObject({
          feedUrl: endpoint,
          revision: active,
          enabled: true,
          feedModuleEnabled: false,
        });
        expect(await readSavedNewsFeed(active)).toEqual({ kind: 'disabled' });
        expect(fixture.get).not.toHaveBeenCalled();
        fixture.omitFeeds = false;

        vi.stubEnv('ASSISTANT_MODULES', 'minimal');
        resetConfigForTest();
        expect(await page()).toContain('The feeds module is disabled.');
        expect(await (await newsSettingsService()).view()).toMatchObject({
          feedUrl: endpoint,
          revision: active,
          enabled: true,
          feedModuleEnabled: false,
        });
        expect(await act('read', active)).toEqual({ message: 'The feeds module is disabled.' });
        expect(await readSavedNewsFeed(active)).toEqual({ kind: 'disabled' });
        expect(fixture.get).not.toHaveBeenCalled();
        vi.stubEnv('ASSISTANT_MODULES', 'all');
        resetConfigForTest();

        expect(await act('read', saved)).not.toHaveProperty('feed');
        expect(fixture.get).not.toHaveBeenCalled();
        fixture.get.mockResolvedValueOnce(feedResponse());
        expect(await act('read', active, { feedUrl: otherFeed })).toMatchObject({
          feed: {
            source: endpoint,
            revision: active,
            items: [
              {
                title: 'Harbor Robotics Fair',
                reason: { kind: 'topic', value: 'Robotics' },
              },
            ],
          },
        });
        expect(fixture.get.mock.calls.map(([url]) => url)).toEqual([endpoint]);

        fixture.session = null;
        fixture.cookie = undefined;
        fixture.get.mockResolvedValueOnce(feedResponse());
        expect(await readSavedNewsFeed(active)).toMatchObject({ kind: 'read', source: endpoint });
        authenticate();
        fixture.get.mockRejectedValueOnce(new DOMException('Timeout', 'TimeoutError'));
        const outage = await act('read', active);
        expect(outage.message).toContain('unavailable');
        expect(outage).not.toHaveProperty('feed');
        fixture.get.mockResolvedValueOnce(feedResponse('<rss><channel/></rss>'));
        expect(await act('read', active)).toEqual({
          message: 'This feed has no items.',
          feed: { source: endpoint, revision: active, items: [] },
        });
        fixture.get.mockResolvedValueOnce(feedResponse('', 302));
        expect(await act('read', active)).not.toHaveProperty('feed');
        expect(fixture.get.mock.calls.map(([url]) => url)).toEqual(Array(5).fill(endpoint));

        const date = (hoursAgo: number) => new Date(+now - hoursAgo * 3_600_000).toUTCString();
        const mixedFeed = rss(
          article('Robotics forged timestamp', 'malformed', '31 Feb 2026 10:00:00 GMT'),
          article('Harbor Vale Library', 'library', date(1)),
          article('harbor  vale library', 'library-copy', date(2)),
          article('Harbor Vale Library update', 'library#reprint', date(3)),
          article('Harbor Robotics Fair', 'fair', date(4)),
          article('Robotics Workshop', 'workshop', date(4)),
          article('Gardens Forum', 'gardens', date(4)),
          article('Harbor Vale Railway', 'railway', date(4)),
          article('Robotics Expo', 'expo', date(4)),
          article('Harbor Vale Museum', 'museum', date(4)),
        );
        fixture.get.mockResolvedValueOnce(feedResponse(mixedFeed));
        const preview = await act('read', active);
        expect(preview.feed).toEqual({
          source: endpoint,
          revision: active,
          items: [
            {
              title: 'Harbor Vale Library',
              url: 'https://harbor-vale.invalid/library',
              reason: { kind: 'place', value: 'Harbor Vale' },
            },
            {
              title: 'Harbor Robotics Fair',
              url: 'https://harbor-vale.invalid/fair',
              reason: { kind: 'topic', value: 'Robotics' },
            },
            {
              title: 'Robotics Workshop',
              url: 'https://harbor-vale.invalid/workshop',
              reason: { kind: 'topic', value: 'Robotics' },
            },
            {
              title: 'Gardens Forum',
              url: 'https://harbor-vale.invalid/gardens',
              reason: { kind: 'topic', value: 'Gardens' },
            },
            {
              title: 'Harbor Vale Railway',
              url: 'https://harbor-vale.invalid/railway',
              reason: { kind: 'place', value: 'Harbor Vale' },
            },
          ],
        });
        if (!preview.feed) throw new Error('Expected matching feed');
        const html = await new Response(
          await renderToReadableStream(<NewsPreview feed={preview.feed} />),
        ).text();
        expect(html.match(/Matches your saved/g)).toHaveLength(5);
        expect(html).toContain('Harbor Vale Library');
        expect(html).not.toContain('Robotics forged timestamp');

        const feedbackFeed = rss(
          article('Transit plans', 'transit', date(1)),
          article('Robotics and Transit', 'travel-robots', date(2)),
          article('Robotics Report', 'report', date(1)),
          article('Robotics archived', 'archived', date(49)),
          article('Robotics tomorrow', 'future', date(-3)),
          article('Robotics undated', 'undated', ''),
        );
        fixture.get.mockResolvedValueOnce(feedResponse(feedbackFeed));
        expect((await act('read', active)).feed?.items.map((item) => item.title)).toEqual([
          'Robotics Report',
          'Robotics and Transit',
        ]);
        expect(
          await act('add-interest', active, { interest: 'topic', feedUrl: otherFeed }),
        ).toMatchObject({
          message: expect.stringContaining('Enter a topic or place'),
        });
        const previousRevision = active;
        expect(
          await act('add-interest', active, {
            interest: 'topic',
            term: 'Transit',
            feedUrl: otherFeed,
          }),
        ).toEqual({ message: 'Preference saved. Preview again to see matching stories.' });
        active = await savedRevision();
        expect(active).not.toBe(previousRevision);
        expect(
          await act('add-interest', previousRevision, { interest: 'topic', term: 'Stale' }),
        ).toMatchObject({
          message: expect.stringContaining('could not be applied'),
        });
        expect(await act('read', previousRevision)).not.toHaveProperty('feed');
        authenticate();
        expect(await (await newsSettingsService()).view()).toMatchObject({
          feedUrl: endpoint,
          revision: active,
          topics: ['Robotics', 'Gardens', 'Transit'],
          places: ['Harbor Vale'],
          enabled: true,
        });
        const afterSave = await page();
        for (const value of [endpoint, active, 'Harbor Vale', 'Gardens', 'Robotics', 'Transit']) {
          expect(afterSave).toContain(value);
        }
        fixture.get.mockResolvedValueOnce(feedResponse(feedbackFeed));
        expect(
          (await act('read', active)).feed?.items.map(({ title, reason }) => [title, reason.value]),
        ).toEqual([
          ['Robotics and Transit', 'Robotics'],
          ['Transit plans', 'Transit'],
          ['Robotics Report', 'Robotics'],
        ]);
        fixture.get.mockResolvedValueOnce(
          feedResponse(rss(article('Robotics unknown date', 'undated', 'invalid'))),
        );
        expect(await act('read', active)).toEqual({
          message: 'No recent stories matched your saved topics or places.',
          feed: { source: endpoint, revision: active, items: [] },
        });

        await act('save', active, {
          ...fields,
          feedUrl: otherFeed,
          topics: 'Robotics',
          places: '',
        });
        const replacement = await savedRevision();
        expect(await (await newsSettingsService()).view()).toMatchObject({
          topics: ['Robotics'],
          places: [],
          enabled: false,
          feedUrl: otherFeed,
        });
        expect(await act('read', replacement)).not.toHaveProperty('feed');
        expect(await act('enable', saved)).toMatchObject({
          message: expect.stringContaining('could not be applied'),
        });
        await act('enable', replacement);
        const enabledReplacement = await savedRevision();

        // Consent is scoped to the saved installation and owner authority.
        const transfer = await import('@assistant/application/news-profile');
        const unsignedAtDestination = transfer.createNewsProfileService({
          repository,
          agentId,
          authority: async () => ({ secret, scope: ['different-installation'] }),
          fetchPublic: fixture.get,
        });
        expect(await unsignedAtDestination.view()).toMatchObject({
          enabled: false,
          feedUrl: otherFeed,
        });
        expect(await unsignedAtDestination.read(enabledReplacement)).toEqual({ kind: 'inactive' });
        if (store) {
          await store.doc('ownerAuth', 'state').update({ sessionGeneration: 4 });
          expect(await readSavedNewsFeed(enabledReplacement)).toEqual({ kind: 'inactive' });
          const { forgetOwnerAuthState } = await import('@/lib/owner-auth/runtime');
          forgetOwnerAuthState();
          authenticate(4);
          await act('enable', enabledReplacement);
        } else {
          vi.stubEnv('ASSISTANT_WORKSPACE_ID', 'different-news-installation');
          resetConfigForTest();
          expect(await readSavedNewsFeed(enabledReplacement)).toEqual({ kind: 'inactive' });
          vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
          resetConfigForTest();
        }

        const pendingRevision = await savedRevision();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<ReturnType<typeof feedResponse>>();
        fixture.get.mockImplementationOnce(() => {
          started.resolve();
          return release.promise;
        });
        const pending = act('read', pendingRevision);
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw new Error('Read never reached fake source');
          }),
        ]);
        expect(await act('disable', pendingRevision)).toEqual({
          message: 'This whole feed is muted.',
        });
        release.resolve(feedResponse());
        expect(await pending).toEqual({ message: expect.stringContaining('no longer enabled') });
        const withdrawn = await (await newsSettingsService()).view();
        expect(withdrawn).toMatchObject({ feedUrl: otherFeed, enabled: false });
        authenticate(store ? 4 : 3);
        const mutedPage = await page();
        expect(mutedPage).toContain('Reads are off for this whole feed.');
        expect(mutedPage).not.toContain('Preview matching stories');
        const beforeMutedRead = fixture.get.mock.calls.length;
        expect(await act('read', withdrawn.revision)).not.toHaveProperty('feed');
        expect(fixture.get).toHaveBeenCalledTimes(beforeMutedRead);
        await act('enable', withdrawn.revision);
        const reenabled = await savedRevision();
        const removing = Promise.withResolvers<void>();
        const respondAfterRemoval = Promise.withResolvers<ReturnType<typeof feedResponse>>();
        fixture.get.mockImplementationOnce(() => {
          removing.resolve();
          return respondAfterRemoval.promise;
        });
        const removedWhileReading = act('read', reenabled);
        await Promise.race([
          removing.promise,
          removedWhileReading.then(() => {
            throw new Error('Read never reached fake source');
          }),
        ]);
        expect(await act('remove', reenabled)).toEqual({ message: 'News settings saved.' });
        respondAfterRemoval.resolve(feedResponse());
        expect(await removedWhileReading).toEqual({
          message: expect.stringContaining('no longer enabled'),
        });
        const removed = await page();
        expect(removed).not.toContain(otherFeed);
        expect(await act('read', pendingRevision)).not.toHaveProperty('feed');
        expect(await act('save', pendingRevision, fields)).toMatchObject({
          message: expect.stringContaining('could not be applied'),
        });
        expect(fixture.get.mock.calls.map(([url]) => url)).toEqual([
          ...Array(9).fill(endpoint),
          otherFeed,
          otherFeed,
        ]);
        await qualifyScheduledNews({
          fixture,
          ownerSecret: secret,
          driver,
          db,
          store,
          agentId,
          act,
          savedRevision,
          settingsPage: page,
          authenticate: () => authenticate(store ? 4 : 3),
          resetConfig: resetConfigForTest,
        });
        expect(await sideEffects()).toEqual(initialEffects);
      } finally {
        vi.doUnmock('../../../../assistant.config.js');
        vi.unstubAllEnvs();
        resetConfigForTest();
      }
    },
    150_000,
  );
}
