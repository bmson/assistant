import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { FirestoreToolExecutionRepository } from '@assistant/firestore';
import { phoneCalendarSharingWindow, readPhoneCalendars } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import {
  disposeStore,
  emulatorStore,
} from '../../../../../../../packages/firestore/src/test-store';

const mocks = vi.hoisted(() => ({ ports: vi.fn() }));
vi.mock('@/lib/server', () => ({ getPhoneCalendarPorts: mocks.ports }));
vi.mock('@/mobile-auth', () => ({
  // The loopback adapter admits only two fixed fixture credentials.
  isMobileAuthed: async () => true,
  mobileUnauthorized: () => Response.json({}, { status: 401 }),
  mobileJson: (value: unknown, init?: ResponseInit) => Response.json(value, init),
}));

import { GET, POST, PUT } from './route';

const palette = [{ id: 'old', name: 'Fixture old source', purpose: 'reference' as const }];
const endpoint = 'http://127.0.0.1:18994';
const calendarPath = '/api/mobile/v1/calendars';
type Trace = { method: string; status: number; body?: Record<string, unknown> };

const driver = process.env.B3_PUBLISHER_FIXTURE_STORE ?? 'firestore';

async function createCache(owner: string) {
  if (driver === 'postgres') {
    const { assertAllocatedTestTarget } = await import('@assistant/db/test-target');
    const databaseUrl = process.env.DATABASE_URL;
    const token = process.env.ASSISTANT_TEST_TARGET_TOKEN;
    if (!databaseUrl || !token)
      throw new Error('Use pnpm test to allocate the disposable PostgreSQL target');
    assertAllocatedTestTarget({
      databaseUrl,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      token,
    });
    const { createDb, createPostgresToolExecutionRepository } = await import('@assistant/db');
    const { agents } = await import('@assistant/db/schema');
    const db = createDb(databaseUrl);
    await db.insert(agents).values({
      id: owner,
      name: 'Synthetic Owner',
      email: `${owner}@example.test`,
      workspacePrefix: `workspace/${owner}`,
    });
    return {
      cache: createPostgresToolExecutionRepository(db),
      dispose: () => db.$client.end({ timeout: 5 }),
    };
  }
  if (driver !== 'firestore') throw new Error('Select the firestore or postgres fixture');
  const store = emulatorStore();
  await store.doc('agents', owner).set({ id: owner, name: 'Synthetic Owner' });
  return { cache: new FirestoreToolExecutionRepository(store), dispose: () => disposeStore(store) };
}

async function createFixture(owner: string, credential: string, race: boolean) {
  const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const { cache, dispose } = await createCache(owner);
  if (!cache.phoneCalendarSharing)
    throw new Error('The selected adapter must support phone calendar sharing');
  const sharing = cache.phoneCalendarSharing;
  async function seedStale(generation: number) {
    const configured = await sharing.apply(
      owner,
      {
        command: generation ? 'select' : 'enable',
        publisherId: 'old-phone',
        expectedGeneration: generation,
        mutationId: `fixture-old-${generation}`,
        consentVersion: 1,
        calendars: palette,
      },
      staleTime,
    );
    expect(configured.ok).toBe(true);
    const result = await sharing.apply(
      owner,
      {
        command: 'snapshot',
        publisherId: 'old-phone',
        expectedGeneration: generation + 1,
        snapshot: {
          ...phoneCalendarSharingWindow('UTC', staleTime),
          timeZone: 'UTC',
          capturedAt: staleTime.toISOString(),
          selectionRevision: generation + 1,
          complete: true,
          truncated: false,
          sourceAvailability: [{ calendarId: 'old', status: 'available', complete: true }],
          calendars: palette,
          events: [],
        },
      },
      staleTime,
    );
    expect(result.ok).toBe(true);
  }
  await seedStale(0);
  return {
    owner,
    credential,
    race,
    staleTime,
    dispose,
    cache,
    sharing,
    seedStale,
    trace: [] as Trace[],
  };
}

function bootstrap(owner: string) {
  return {
    generatedAt: new Date().toISOString(),
    identity: { id: owner, name: 'Synthetic Owner' },
    shell: {
      dashboard: { pendingApprovals: 0, needsAttention: 0, presence: 'idle' },
      memoryHealth: { totalUsable: 0, notYetOrganized: 0, awaitingReview: 0, ownerConfirmed: 0 },
    },
    conversation: {
      conversation: {
        id: 'synthetic-conversation',
        title: 'Synthetic conversation',
        isPrimary: true,
      },
      agentName: 'Synthetic Owner',
      agentTimezone: 'UTC',
      messages: [],
      models: [],
      canArchive: false,
    },
  };
}

const donePath = process.env.B3_PUBLISHER_FIXTURE_DONE;
it.skipIf(!donePath)(
  'serves the isolated iPhone fixture and checks storage independently after the taps',
  async () => {
    if (!donePath?.startsWith('/tmp/b3-publisher-'))
      throw new Error('Use a disposable done file in /tmp');
    const positive = await createFixture(
      '00000000-0000-4000-8000-000000000031',
      'synthetic-calendar-recovery',
      false,
    );
    const negative = await createFixture(
      '00000000-0000-4000-8000-000000000032',
      'synthetic-calendar-race',
      true,
    );
    const context = new AsyncLocalStorage<typeof positive>();
    mocks.ports.mockImplementation(async () => {
      const fixture = context.getStore();
      if (!fixture) throw new Error('Missing synthetic request context');
      return {
        agentId: fixture.owner,
        ownerEmail: 'owner@example.test',
        timeZone: 'UTC',
        cache: fixture.cache,
      };
    });

    const handlers = { GET, POST, PUT } as const;
    async function handle(incoming: IncomingMessage, outgoing: ServerResponse) {
      const fixture =
        incoming.headers.authorization === `Bearer ${positive.credential}`
          ? positive
          : incoming.headers.authorization === `Bearer ${negative.credential}`
            ? negative
            : null;
      const path = incoming.url;
      const method = incoming.method;
      if (!fixture) {
        outgoing.writeHead(401).end();
        return;
      }
      if (path === '/api/mobile/v1/bootstrap' && method === 'GET') {
        outgoing
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(bootstrap(fixture.owner)));
        return;
      }
      if (path !== calendarPath || (method !== 'GET' && method !== 'POST' && method !== 'PUT')) {
        outgoing.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of incoming) {
        size += chunk.length;
        if (size > 800_000) {
          outgoing.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString();
      const payload = body ? JSON.parse(body) : undefined;
      if (
        fixture.race &&
        method === 'POST' &&
        !fixture.trace.some((entry) => entry.method === 'POST')
      ) {
        await fixture.seedStale(1);
      }
      const response = await context.run(fixture, () =>
        handlers[method](new Request(endpoint + path, { method, ...(body ? { body } : {}) })),
      );
      fixture.trace.push({ method, status: response.status, body: payload });
      console.log(
        fixture.owner,
        method,
        response.status,
        method === 'POST' ? payload.expectedGeneration : '',
      );
      outgoing
        .writeHead(response.status, { 'content-type': 'application/json' })
        .end(await response.text());
    }
    const errors: unknown[] = [];
    const server = createServer((req, res) => {
      void handle(req, res).catch((error) => {
        errors.push(error);
        res.writeHead(500).end();
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(18994, '127.0.0.1', resolve);
      });
      console.log('B3 loopback fixture ready');
      const deadline = Date.now() + 390_000;
      while (!existsSync(donePath) && Date.now() < deadline) await delay(100);
      expect(existsSync(donePath)).toBe(true);
      expect(errors).toEqual([]);
      const writes = (fixture: typeof positive) =>
        fixture.trace.filter((entry) => entry.method !== 'GET');
      const accepted = writes(positive);
      expect(accepted.map(({ method, status }) => [method, status])).toEqual([
        ['POST', 200],
        ['PUT', 200],
      ]);
      expect(accepted[0]?.body).toMatchObject({
        command: 'replace',
        expectedGeneration: 1,
        calendars: [{ id: 'wanted' }],
      });
      expect((accepted[0]?.body?.calendars as unknown[])?.length).toBe(1);
      const publisher = accepted[0]?.body?.publisherId;
      expect(publisher).toEqual(expect.any(String));
      expect(publisher).not.toBe('old-phone');
      const fresh = await positive.sharing.get(positive.owner);
      const canonical = await readPhoneCalendars(positive.cache, positive.owner);
      expect(fresh).toMatchObject({
        publisherId: publisher,
        generation: 2,
        calendars: [{ id: 'wanted' }],
      });
      expect(canonical).toMatchObject({
        capturedAt: fresh?.capturedAt,
        selectionRevision: 2,
        complete: true,
        calendars: [{ id: 'wanted' }],
      });
      expect(canonical?.calendars.map((calendar) => calendar.id)).toEqual(['wanted']);
      expect(canonical?.events.map((event) => event.calendarId)).toEqual(['wanted']);
      expect(Date.now() - Date.parse(canonical?.capturedAt ?? '')).toBeLessThan(30 * 60_000);
      expect(writes(negative).map(({ method, status }) => [method, status])).toEqual([
        ['POST', 409],
      ]);
      expect(writes(negative)[0]?.body?.expectedGeneration).toBe(1);
      expect(await negative.sharing.get(negative.owner)).toMatchObject({
        publisherId: 'old-phone',
        generation: 2,
        capturedAt: negative.staleTime.toISOString(),
      });
      expect(await readPhoneCalendars(negative.cache, negative.owner)).toMatchObject({
        capturedAt: negative.staleTime.toISOString(),
        selectionRevision: 2,
        calendars: [{ id: 'old' }],
      });
      console.log(
        'Independent stored snapshot readback',
        JSON.stringify({
          driver,
          replacement: {
            publisherId: fresh?.publisherId,
            generation: fresh?.generation,
            capturedAt: canonical?.capturedAt,
            calendarIDs: canonical?.calendars.map((calendar) => calendar.id),
          },
          conflict: {
            publisherId: 'old-phone',
            generation: 2,
            capturedAt: negative.staleTime.toISOString(),
            calendarIDs: ['old'],
          },
        }),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([positive.dispose(), negative.dispose()]);
    }
  },
  420_000,
);
