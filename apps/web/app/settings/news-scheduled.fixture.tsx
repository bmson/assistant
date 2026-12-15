import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstallationStore } from '@assistant/firestore';
import type { Records } from '@assistant/persistence';
import { renderToReadableStream } from 'react-dom/server';
import { expect, vi } from 'vitest';

export const origin = 'http://localhost:3000';
export const endpoint = 'https://harbor-vale.invalid/feed.xml';
export const otherFeed = 'https://harbor-vale.invalid/other.xml';
export const rss = (...items: string[]) => `<rss><channel>${items.join('')}</channel></rss>`;
export function article(title: string, path: string, published: string) {
  return `<item><title>${title}</title><link>https://harbor-vale.invalid/${path}</link><pubDate>${published}</pubDate></item>`;
}
export function feedResponse(
  body = rss(article('Harbor Robotics Fair', 'story', new Date(Date.now() - 60_000).toUTCString())),
  status = 200,
) {
  return {
    status,
    headers: { contentType: 'application/rss+xml', contentEncoding: '', location: otherFeed },
    body: (async function* () {
      yield Buffer.from(body);
    })(),
    cancel: vi.fn(),
  };
}

export const serviceSecret = 'synthetic-d11-briefing-service-secret';
export const newsMobileFixtureBearer = 'synthetic-only-personal-news-mobile-credential';
const internalEndpoint = `${origin}/api/internal/briefing-news`;
const newsFields = {
  topics: 'Robotics',
  places: 'Harbor Vale\nNorth Reach',
  feedUrl: endpoint,
};

export async function qualifyScheduledNews(input: {
  fixture: {
    get: ReturnType<typeof vi.fn>;
    search: ReturnType<typeof vi.fn>;
    article: ReturnType<typeof vi.fn>;
    omitFeeds: boolean;
  };
  ownerSecret: string;
  deps: import('../../../agent/src/deps').AgentDeps;
  driver: 'postgres' | 'firestore';
  db: import('@assistant/db').Db | null;
  store: InstallationStore | null;
  agentId: string;
  authenticate(): void;
  act(
    command: string,
    revision?: string | null,
    fields?: Record<string, string>,
  ): Promise<{ message: string }>;
  savedRevision(): Promise<string>;
  settingsPage(): Promise<string>;
  resetConfig(): void;
}) {
  const { db, store, agentId, act, savedRevision, fixture, ownerSecret, deps } = input;
  const [
    { executeAgentTask },
    { runScheduleBatch },
    postgres,
    firestore,
    persistence,
    { proactivePublishingCostsView, savedPulseDeliveriesView },
    { POST },
    { ResponseCards, responseCardPayloads, rendersAllCards },
    { eq },
  ] = await Promise.all([
    import('../../../agent/src/task-runner'),
    import('@assistant/core/workflow/schedules'),
    import('@assistant/db'),
    import('@assistant/firestore'),
    import('@assistant/persistence'),
    import('@assistant/application/tasks'),
    import('../api/internal/briefing-news/route'),
    import('../chat/[id]/response-card'),
    import('drizzle-orm'),
  ]);

  const tasks = deps.persistence?.tasks;
  const notices = deps.persistence?.ownerNotices;
  if (!tasks || (!db && !notices?.readBriefingPublication))
    throw new Error('Incomplete worker composition');
  const router = vi.spyOn(deps.router, 'object').mockImplementation(async () => {
    return {
      ok: true,
      modelId: 'synthetic',
      object: { lead: 'Review the independently due item.' },
    } as never;
  });
  const notify = vi
    .spyOn(deps.outOfBandNotifier, 'notifyOwner')
    .mockImplementation(async () =>
      persistence.notificationLeg('out-of-band', 'skipped', 'synthetic-transport'),
    );
  const dispatch = vi.spyOn(deps.dispatcher, 'dispatch');
  const { calendarModule } = await import('@assistant/modules');
  const calendar = deps.modules.requireExports(calendarModule);
  const calendarConfigured = vi.spyOn(calendar, 'configured').mockReturnValue(true);
  const rankedTitle = 'Library volunteer orientation';
  let rankedStart: Date | undefined;
  const calendarApi = vi.spyOn(calendar, 'api').mockImplementation(async (url) => {
    const { pathname: path, searchParams } = new URL(url);
    if (path.endsWith('/users/me/calendarList'))
      return {
        items: [
          {
            id: 'news-fixture-calendar',
            summary: 'Fictional primary calendar',
            primary: true,
            accessRole: 'owner',
            dataOwner: deps.config.ASSISTANT_EMAIL,
          },
        ],
      };
    if (path.endsWith('/calendars/news-fixture-calendar/events')) {
      const from = Date.parse(searchParams.get('timeMin') ?? '');
      const to = Date.parse(searchParams.get('timeMax') ?? '');
      if (!rankedStart || !(from <= rankedStart.getTime() && rankedStart.getTime() < to))
        return { items: [] };
      return {
        items: [
          {
            id: 'library-orientation',
            summary: rankedTitle,
            status: 'confirmed',
            location: 'Fictional civic library',
            organizer: { email: 'organizer@fictional-venue.example' },
            attendees: [{ email: deps.config.OWNER_EMAIL, responseStatus: 'accepted' }],
            start: { dateTime: rankedStart.toISOString() },
            end: { dateTime: new Date(rankedStart.getTime() + 60 * 60_000).toISOString() },
          },
        ],
      };
    }
    throw new Error('Unexpected calendar fixture request');
  });
  if (store) {
    await store.doc('coordination', 'budget-policy').set({
      dailyLimitMicros: 1_000_000,
      monthlyLimitMicros: 3_000_000,
      softPct: 80,
    });
  } else if (db) {
    await db.update(postgres.schedules).set({ enabled: false });
    await db
      .update(postgres.agents)
      .set({ timezone: 'UTC' })
      .where(eq(postgres.agents.id, agentId));
  }
  const schedules = store
    ? new firestore.FirestoreScheduleRepository(store)
    : db
      ? postgres.createPostgresScheduleRepository(db)
      : null;
  if (!schedules) throw new Error('Missing schedule store');
  // Keep these occurrences separate from the initial B7 qualification, and
  // ahead of PostgreSQL's real task creation clock for watchdog readback.
  const epoch = new Date();
  const clock = (day: number) =>
    new Date(
      Date.UTC(epoch.getUTCFullYear(), epoch.getUTCMonth(), epoch.getUTCDate() + 30 + day, 7, 45),
    );
  // Arm the ordinary seeded daily briefing. The following days are advanced by the scheduler itself.
  const template = { type: 'scheduled', job: 'briefing.compose', instruction: 'Daily briefing' };
  const schedule = await schedules.ensure({
    agentId,
    name: persistence.DAILY_BRIEFING,
    cron: '45 7 * * *',
    taskTemplate: template,
    enabled: true,
    nextRunAt: clock(0),
  });
  if (db) {
    await db
      .update(postgres.schedules)
      .set({
        enabled: true,
        cron: '45 7 * * *',
        nextRunAt: clock(0),
        lastRunAt: null,
        taskTemplate: template,
      })
      .where(eq(postgres.schedules.id, schedule.id));
  }
  const messageEvidence: Array<{
    name: string;
    taskId: string;
    messageId: string;
    conversationId: string;
    stories: unknown;
    html: string;
  }> = [];
  function routeRequest(body: Record<string, unknown>, token = serviceSecret) {
    return POST(
      new Request(internalEndpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  }
  let mutateAfterRead: ((taskId: string, revision: string) => Promise<void>) | undefined;
  let verifyIngress = true;
  const statuses: number[] = [];
  let completedWithdrawals = 0;
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe(internalEndpoint);
    expect(init?.redirect).toBe('error');
    const request = new Request(url, init);
    const body = await request.clone().json();
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('authorization')).toBe(`Bearer ${serviceSecret}`);
    expect(Object.keys(body).sort()).toEqual([
      'agentId',
      'installationId',
      'leaseToken',
      'revision',
      ...(body.source === 'query' ? ['source'] : []),
      'taskId',
    ]);
    if (verifyIngress) {
      verifyIngress = false;
      expect((await routeRequest(body, ownerSecret)).status).toBe(403);
      expect((await routeRequest({ ...body, source: otherFeed })).status).toBe(400);
      for (const field of ['taskId', 'agentId', 'leaseToken', 'revision', 'installationId']) {
        expect((await routeRequest({ ...body, [field]: randomUUID() })).status).toBe(204);
      }
      fixture.omitFeeds = true;
      try {
        expect((await routeRequest(body)).status).toBe(204);
      } finally {
        fixture.omitFeeds = false;
      }
      vi.stubEnv('ASSISTANT_MODULES', 'minimal');
      input.resetConfig();
      try {
        expect((await routeRequest(body)).status).toBe(204);
      } finally {
        vi.stubEnv('ASSISTANT_MODULES', 'all');
        input.resetConfig();
      }
      expect(fixture.get).not.toHaveBeenCalled();
    }
    const result = await POST(request);
    statuses.push(result.status);
    if (mutateAfterRead) {
      expect(result.status).toBe(200);
      await mutateAfterRead(body.taskId, body.revision);
      completedWithdrawals += 1;
    }
    return result;
  });
  async function resetSource() {
    input.authenticate();
    expect(await act('save', await savedRevision(), newsFields)).toEqual({
      message: 'News settings saved.',
    });
    expect(await act('enable', await savedRevision())).toEqual({ message: 'News settings saved.' });
  }
  async function scheduleDue(day: number) {
    vi.setSystemTime(clock(day));
    input.authenticate();
    const fired = await runScheduleBatch(schedules!, 'UTC', { now: clock(day) });
    expect(fired).toEqual([{ schedule: 'daily-briefing', taskId: expect.any(String) }]);
    expect(await runScheduleBatch(schedules!, 'UTC', { now: clock(day) })).toEqual([]);
    const row = fired[0];
    if (!row) throw new Error('Missing daily briefing task');
    return row.taskId;
  }
  const readPublication = (taskId: string) =>
    db
      ? postgres.readPostgresSavedBriefing(db, agentId, taskId)
      : notices?.readBriefingPublication?.(agentId, taskId);
  async function readCheckpoint(taskId: string, outcome: { kind: string; messageId?: string }) {
    const name = persistence.briefingCursorName(agentId, schedule.id);
    const raw = db
      ? (
          await db
            .select()
            .from(postgres.maintenanceCursors)
            .where(eq(postgres.maintenanceCursors.name, name))
        )[0]?.cursor
      : (await store!.doc('maintenanceCursors', name).get()).get('cursor');
    const checkpoint = persistence.readBriefingWatchdogRecord(raw);
    expect(checkpoint).toMatchObject({ agentId, scheduleId: schedule.id, taskId, outcome });
    return checkpoint;
  }
  async function openSaved(taskId: string, name?: string) {
    const receipt = await readPublication(taskId);
    if (!receipt) {
      const row = await tasks?.getTask(taskId);
      throw new Error(`No canonical briefing publication for ${name}: ${row?.progress}`);
    }
    const rows = db
      ? await db.select().from(postgres.messages).where(eq(postgres.messages.taskId, taskId))
      : (await store!.collection('messages').where('taskId', '==', taskId).get()).docs.map((doc) =>
          firestore.decodeRecord<Records['messages']>(doc.data()),
        );
    expect(rows).toHaveLength(1);
    const message = rows[0];
    if (!message || !(message.createdAt instanceof Date)) {
      throw new Error('Missing persisted briefing message timestamp');
    }
    expect(message).toMatchObject({
      id: receipt.messageId,
      conversationId: receipt.conversationId,
      role: 'assistant',
    });
    const cards = responseCardPayloads(message.parts as unknown[]);
    expect(rendersAllCards(cards)).toBe(true);
    const html = await new Response(
      await renderToReadableStream(<ResponseCards cards={cards} timeZone="UTC" />),
    ).text();
    const stories = persistence.savedNewsStories(message.parts);
    if (name) messageEvidence.push({ name, taskId, ...receipt, stories, html });
    return {
      receipt: { ...receipt, createdAt: message.createdAt },
      html,
      stories,
      text: message.text,
    };
  }
  async function readNewsMetrics(taskId: string, receipt: { messageId: string; createdAt: Date }) {
    const asOf = new Date(+receipt.createdAt + 1);
    const readCosts = db
      ? postgres.postgresBriefingCostPublications(db)
      : firestore.firestoreBriefingCostPublications(store!);
    const publications = (await readCosts(agentId, asOf)).filter(
      (publication) => publication.taskId === taskId,
    );
    expect(publications).toMatchObject([
      { messageId: receipt.messageId, canonicalPublication: true },
    ]);
    const claims = persistence.savedScheduledPublicationClaims(publications);
    const activity = await savedPulseDeliveriesView(async () => claims, agentId, asOf);
    return {
      delivery: activity.byKind.find(({ label }) => label === 'Personal news'),
      cost: proactivePublishingCostsView([], publications).byKind.find(
        ({ label }) => label === 'Personal news',
      ),
    };
  }
  async function readNewsRatingCount(asOf: Date) {
    const { getActivityPulseCardRatings } = await import('@/lib/task-activity');
    const ratings = await getActivityPulseCardRatings(asOf);
    expect(ratings).not.toBeNull();
    return ratings?.find(({ label }) => label === 'Personal news');
  }
  function newsRatingTarget(
    taskId: string,
    receipt: { messageId: string; conversationId: string },
  ) {
    const { messageId, conversationId } = receipt;
    return { messageId, conversationId, cardId: persistence.newsDigestMomentKey(taskId) };
  }
  async function loseLease(taskId: string, status: 'pending' | 'running') {
    const update =
      status === 'running'
        ? { status, lockedUntil: new Date(0) }
        : { status, lockedUntil: null, leaseToken: null };
    if (db) await db.update(postgres.tasks).set(update).where(eq(postgres.tasks.id, taskId));
    else await store!.doc('tasks', taskId).update(update);
  }
  async function addAttention(day: number) {
    const id = randomUUID();
    const attention = {
      id,
      agentId,
      type: 'adhoc',
      trust: 'owner',
      status: 'needs_attention',
      title: `Independent reminder ${day}`,
      progress: 'Owner review due.',
      updatedAt: clock(day),
      createdAt: clock(day),
    };
    if (db) await db.insert(postgres.tasks).values(attention);
    else await store!.doc('tasks', id).set({ ...attention, lockedUntil: null, archivedAt: null });
    return id;
  }
  async function finishAttention(id: string) {
    if (db)
      await db.update(postgres.tasks).set({ status: 'done' }).where(eq(postgres.tasks.id, id));
    else await store!.doc('tasks', id).update({ status: 'done' });
  }
  try {
    vi.setSystemTime(clock(0));
    fixture.get.mockReset();
    await resetSource();
    const date = new Date(+clock(0) - 60_000).toUTCString();
    const stories = [
      article('Harbor Vale Library', 'library', date),
      article('North Reach Rail', 'rail', date),
      article('Robotics Fair', 'fair', date),
      article('Harbor Vale Museum', 'museum', date),
      article('Robotics Workshop', 'workshop', date),
    ];
    const firstId = await scheduleDue(0);
    fixture.get.mockResolvedValueOnce(
      feedResponse(
        rss(
          ...stories,
          article('Robotics Sixth', 'sixth', date),
          article('Weather only', 'weather', date),
          article('Robotics Invalid Date', 'invalid-date', 'not a date'),
          article('Harbor Vale Library', 'duplicate-title', date),
          article('Harbor Vale Library update', 'library#fragment', date),
        ),
      ),
    );
    expect(await executeAgentTask(deps, firstId)).toMatchObject({ outcome: 'done' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([200]);
    const first = await openSaved(firstId, 'First morning');
    expect(first.stories.map(({ reason }) => reason.value)).toEqual([
      'Harbor Vale',
      'North Reach',
      'Robotics',
      'Harbor Vale',
      'Robotics',
    ]);
    expect(first.html.match(/Matches your saved/g)).toHaveLength(5);
    const newsMetrics = {
      delivery: { label: 'Personal news', delivered: 1, recordOnly: 0 },
      cost: { label: 'Personal news', saved: 1, shared: 1, unknown: 0 },
    };
    expect(await readNewsMetrics(firstId, first.receipt)).toEqual(newsMetrics);
    console.log('H3_MORNING_NEWS', input.driver, firstId, first.receipt.messageId);
    const firstUrls = ['library', 'rail', 'fair', 'museum', 'workshop'].map(
      (slug) => new URL(slug, endpoint).href,
    );
    expect(first.stories.map(({ url }) => url)).toEqual(firstUrls);
    for (const url of firstUrls) expect(first.html).toContain(`href="${url}"`);
    expect(first.html).not.toContain(`href="${new URL('sixth', endpoint).href}"`);
    expect(first.html).toContain('https://harbor-vale.invalid/library');
    expect(first.text).toContain('Here’s your personal news.');
    expect(first.text).not.toContain('Harbor Vale Library');
    expect(fixture.get).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    // Simulate completion being lost after the append, forcing an actual reclaimed worker replay.
    await loseLease(firstId, 'pending');
    expect(await executeAgentTask(deps, firstId)).toMatchObject({ outcome: 'done' });
    expect(await openSaved(firstId)).toEqual(first);
    expect(await readNewsMetrics(firstId, first.receipt)).toEqual(newsMetrics);
    expect(fixture.get).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    const secondId = await scheduleDue(1);
    fixture.get.mockResolvedValueOnce(
      feedResponse(
        rss(
          ...stories,
          article('North Reach New Ferry', 'new-ferry', new Date(+clock(1) - 60_000).toUTCString()),
        ),
      ),
    );
    expect(await executeAgentTask(deps, secondId)).toMatchObject({ outcome: 'done' });
    const second = await openSaved(secondId, 'Next morning');
    expect(second.stories.map(({ title }) => title)).toEqual(['North Reach New Ferry']);
    expect(second.html).not.toContain('Harbor Vale Library');
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    const thirdId = await scheduleDue(2);
    const thirdDate = new Date(+clock(2) - 60_000).toUTCString();
    fixture.get.mockResolvedValueOnce(
      feedResponse(
        rss(
          article('Harbor Vale Library republished', 'library', thirdDate),
          article('Robotics Lab Opens', 'lab-opens', thirdDate),
        ),
      ),
    );
    expect(await executeAgentTask(deps, thirdId)).toMatchObject({ outcome: 'done' });
    const third = await openSaved(thirdId, 'Republished story on the third morning');
    expect(third.stories.map(({ title }) => title)).toEqual(['Robotics Lab Opens']);
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    const withdraw = [
      async (_taskId: string, revision: string) => {
        expect(await act('disable', revision)).toEqual({ message: 'This whole feed is muted.' });
      },
      async (_taskId: string, revision: string) => {
        expect(await act('remove', revision)).toEqual({ message: 'News settings saved.' });
      },
      async (_taskId: string, revision: string) => {
        expect(await act('save', revision, { ...newsFields, feedUrl: otherFeed })).toEqual({
          message: 'News settings saved.',
        });
      },
      async (taskId: string) => loseLease(taskId, 'running'),
    ];
    for (const [i, mutation] of withdraw.entries()) {
      const day = i + 3;
      const taskId = await scheduleDue(day);
      await resetSource();
      const attentionId = await addAttention(day);
      mutateAfterRead = mutation;
      fixture.get.mockResolvedValueOnce(
        feedResponse(
          rss(
            article(
              `Robotics Race ${day}`,
              `race-${day}`,
              new Date(+clock(day) - 60_000).toUTCString(),
            ),
          ),
        ),
      );
      await executeAgentTask(deps, taskId);
      const saved = await openSaved(
        taskId,
        [
          'Mute before commit',
          'Remove before commit',
          'Replace before commit',
          'Lease expired before commit',
        ][i],
      );
      expect(saved.stories).toEqual([]);
      expect(await readNewsMetrics(taskId, saved.receipt)).toEqual({
        delivery: undefined,
        cost: undefined,
      });
      if (store) {
        const { pulseCardRatingAction } = await import('../chat/pulse-rating-actions');
        expect(await pulseCardRatingAction(newsRatingTarget(taskId, saved.receipt))).toBeNull();
      }
      expect(saved.html).toContain(`Independent reminder ${day}`);
      expect(saved.html).not.toContain(`Robotics Race ${day}`);
      expect(JSON.stringify(router.mock.calls)).not.toContain('Robotics Race');
      await finishAttention(attentionId);
    }
    expect(statuses).toEqual(Array(7).fill(200));
    expect(completedWithdrawals).toBe(4);
    expect(dispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(notify.mock.calls)).not.toContain('Robotics Race');
    expect(fixture.get.mock.calls.map(([url]) => url)).toEqual(Array(7).fill(endpoint));
    mutateAfterRead = undefined;
    const { newsStoryFeedbackAction } = await import('../chat/news-feedback-actions');
    const { newsSettingsService } = await import('@/lib/server');
    const { messageId, conversationId } = first.receipt;
    const anchor = (index: number) => ({ messageId, conversationId, index });
    const change = async (
      index: number,
      command: import('@assistant/persistence').NewsStoryCommand,
    ) => newsStoryFeedbackAction(anchor(index), { command, revision: await savedRevision() });

    await resetSource();
    const beforeFeedback = fixture.get.mock.calls.length;
    expect(
      await newsStoryFeedbackAction({ ...anchor(0), conversationId: randomUUID() }),
    ).toBeNull();
    const rev = await savedRevision();
    const competing = await Promise.all([
      newsStoryFeedbackAction(anchor(0), { command: 'mute-story', revision: rev }),
      newsStoryFeedbackAction(anchor(2), { command: 'mute-topic', revision: rev }),
    ]);
    expect(competing.filter((result) => result?.saved)).toHaveLength(1);
    expect(await change(0, 'mute-story')).toMatchObject({ saved: true });
    const mutedStoryRevision = await savedRevision();
    expect(
      await newsStoryFeedbackAction(anchor(0), { command: 'mute-story', revision: rev }),
    ).toMatchObject({
      saved: false,
      revision: mutedStoryRevision,
      choices: expect.arrayContaining([{ command: 'mute-story', active: true }]),
    });
    expect(await change(2, 'mute-topic')).toMatchObject({ saved: true });
    expect(await change(1, 'prefer')).toMatchObject({ saved: true });
    expect(
      await act('save', await savedRevision(), { ...newsFields, topics: 'Robotics\nGardens' }),
    ).toEqual({
      message: 'News settings saved.',
    });
    input.authenticate();
    const choices = (await (await newsSettingsService()).view()).feedback;
    expect(choices.map(({ kind }) => kind).sort()).toEqual(['prefer', 'story', 'topic']);
    const settingsHtml = await input.settingsPage();
    for (const label of [
      'Saved news preferences',
      'Harbor Vale Library',
      'Muted topic',
      'Prioritize',
      'North Reach',
    ]) {
      expect(settingsHtml).toContain(label);
    }
    expect(await newsStoryFeedbackAction(anchor(1))).toMatchObject({
      choices: expect.arrayContaining([{ command: 'prefer', active: true }]),
    });
    expect(await openSaved(firstId)).toEqual(first);
    expect(fixture.get).toHaveBeenCalledTimes(beforeFeedback);
    if (store) {
      expect((await store.doc('newsProfiles', agentId).get()).data()).not.toHaveProperty(
        'feedback',
      );
      expect((await store.doc('newsFeedback', agentId).get()).get('rules')).toEqual(choices);
    }

    const fresh = (day: number, minutes = 1) =>
      new Date(+clock(day) - minutes * 60_000).toUTCString();
    const mutedId = await scheduleDue(7);
    fixture.get.mockResolvedValueOnce(
      feedResponse(
        rss(
          article('Harbor Vale Library', 'library', fresh(7)),
          article('Robotics in Harbor Vale', 'mixed-topic', fresh(7)),
          ...[4, 2, 0, 3, 1].map((i) =>
            article(`Harbor Vale Roundup ${i}`, `roundup-${i}`, fresh(7, i + 2)),
          ),
          article('North Reach Ferry Extension', 'prefer-new', fresh(7, 20)),
        ),
      ),
    );
    expect(await executeAgentTask(deps, mutedId)).toMatchObject({ outcome: 'done' });
    const muted = await openSaved(mutedId, 'Saved feedback applied');
    expect(muted.stories.map(({ title }) => title)).toEqual([
      'North Reach Ferry Extension',
      'Harbor Vale Roundup 0',
      'Harbor Vale Roundup 1',
      'Harbor Vale Roundup 2',
      'Harbor Vale Roundup 3',
    ]);
    expect(muted.stories[0]?.reason).toEqual({ kind: 'place', value: 'North Reach' });

    const readsBeforeReplay = fixture.get.mock.calls.length;
    await loseLease(mutedId, 'pending');
    expect(await executeAgentTask(deps, mutedId)).toMatchObject({ outcome: 'done' });
    expect(await openSaved(mutedId)).toEqual(muted);
    expect(fixture.get).toHaveBeenCalledTimes(readsBeforeReplay);

    const undo = async (kind: string) => {
      const rule = choices.find((choice) => choice.kind === kind);
      if (!rule) throw new Error('Missing feedback for undo');
      expect(await act('undo-feedback', await savedRevision(), { key: rule.key })).toEqual({
        message: 'News settings saved.',
      });
    };
    for (const kind of ['story', 'topic', 'prefer']) await undo(kind);
    expect((await (await newsSettingsService()).view()).feedback).toEqual([]);
    expect(await input.settingsPage()).not.toContain('Saved news preferences');
    expect(await newsStoryFeedbackAction(anchor(0))).toMatchObject({
      choices: expect.arrayContaining([{ command: 'mute-story', active: false }]),
    });

    if (store) {
      const { pulseCardRatingAction } = await import('../chat/pulse-rating-actions');
      const target = newsRatingTarget(firstId, first.receipt);
      const asOf = new Date(+first.receipt.createdAt + 60_000);
      const count = { label: 'Personal news', eligible: 1, rated: 0, useful: 0 };
      expect(await readNewsRatingCount(asOf)).toEqual(count);
      expect(await pulseCardRatingAction(target)).toEqual({
        receipt: { revision: 0, verdict: null },
        conflict: false,
      });
      const resumeAt = new Date();
      vi.setSystemTime(new Date(+first.receipt.createdAt + 1_000));
      input.authenticate();
      try {
        const useful = {
          verdict: 'useful' as const,
          expectedRevision: 0,
          operationId: randomUUID(),
        };
        const usefulReceipt = { receipt: { revision: 1, verdict: 'useful' }, conflict: false };
        expect(await pulseCardRatingAction(target, useful)).toEqual(usefulReceipt);
        expect(await pulseCardRatingAction(target, useful)).toEqual(usefulReceipt);
        expect(await readNewsRatingCount(asOf)).toEqual({ ...count, rated: 1, useful: 1 });
        expect(
          await pulseCardRatingAction(target, { ...useful, operationId: randomUUID() }),
        ).toEqual({ ...usefulReceipt, conflict: true });
        expect(
          await pulseCardRatingAction({ ...target, conversationId: randomUUID() }, useful),
        ).toBeNull();
        expect(
          await new firestore.FirestorePulseCardRatingRepository(store).rating({
            ...target,
            agentId: randomUUID(),
          }),
        ).toBeNull();
        const negative = {
          verdict: 'not_useful' as const,
          reason: 'not_relevant' as const,
          expectedRevision: 1,
          operationId: randomUUID(),
        };
        const savedVote = await pulseCardRatingAction(target, negative);
        expect(savedVote).toMatchObject({
          receipt: { revision: 2, verdict: 'not_useful' },
          conflict: false,
          feedback: { reason: negative.reason, operationId: negative.operationId },
        });
        expect(await pulseCardRatingAction(target)).toEqual(savedVote);
        expect(await pulseCardRatingAction(target, negative)).toEqual(savedVote);
        expect(await readNewsRatingCount(asOf)).toEqual({ ...count, rated: 1 });
        const rankingFeedback = await firestore.firestorePulseCardRatings(store)({
          agentId,
          since: first.receipt.createdAt,
          until: asOf,
          limit: 20,
          source: 'morning-stack',
        });
        expect(rankingFeedback.map(({ kind }) => kind)).not.toContain(persistence.newsDigestKind);
        expect((await (await newsSettingsService()).view()).feedback).toEqual([]);
        const message = store.doc('messages', messageId);
        await message.update({ hiddenAt: new Date() });
        try {
          expect(await pulseCardRatingAction(target)).toBeNull();
          expect(await readNewsRatingCount(asOf)).toBeUndefined();
        } finally {
          await message.update({ hiddenAt: null });
        }
        expect(await pulseCardRatingAction(target)).toEqual(savedVote);
        console.log(
          'H3_MORNING_NEWS_RATING',
          target.cardId,
          messageId,
          savedVote?.receipt.revision,
        );
      } finally {
        vi.setSystemTime(resumeAt);
        input.authenticate();
      }
    }

    const controlId = await scheduleDue(8);
    fixture.get.mockResolvedValueOnce(
      feedResponse(
        rss(
          article('Harbor Vale Library', 'library', fresh(8)),
          article('Robotics in Harbor Vale', 'mixed-topic', fresh(8)),
          ...Array.from({ length: 3 }, (_, i) =>
            article(`Harbor Vale Follow-up ${i}`, `follow-up-${i}`, fresh(8, i + 3)),
          ),
          article('North Reach New Pier', 'north-control', fresh(8, 20)),
        ),
      ),
    );
    expect(await executeAgentTask(deps, controlId)).toMatchObject({ outcome: 'done' });
    const control = await openSaved(controlId, 'Undo and exact-story positive control');
    expect(control.stories.map(({ title }) => title)).toEqual([
      'Robotics in Harbor Vale',
      'Harbor Vale Library',
      'Harbor Vale Follow-up 0',
      'Harbor Vale Follow-up 1',
      'Harbor Vale Follow-up 2',
    ]);

    const raceId = await scheduleDue(9);
    const feedbackAttentionId = await addAttention(9);
    mutateAfterRead = async (_taskId, revision) => {
      expect(
        await newsStoryFeedbackAction(anchor(0), { command: 'prefer', revision }),
      ).toMatchObject({ saved: true });
    };
    fixture.get.mockResolvedValueOnce(
      feedResponse(rss(article('Harbor Vale Race', 'feedback-race', fresh(9)))),
    );
    await executeAgentTask(deps, raceId);
    const race = await openSaved(raceId, 'Preference changed before commit');
    expect(race.stories).toEqual([]);
    expect(race.html).toContain('Independent reminder 9');
    expect(completedWithdrawals).toBe(5);
    expect(statuses).toEqual(Array(10).fill(200));
    expect(fixture.get.mock.calls.map(([url]) => url)).toEqual(Array(10).fill(endpoint));

    await finishAttention(feedbackAttentionId);
    mutateAfterRead = undefined;
    expect(await act('disable', await savedRevision())).toEqual({
      message: 'This whole feed is muted.',
    });
    const { changeSavedNewsSearch } = await import('./news-actions');
    const { savedNewsSearchSettings } = await import('@/lib/server');
    const query = 'Harbor Vale robotics exhibition';
    const queryChoice = async () => (await savedNewsSearchSettings()).view();
    async function queryAction(command: 'enable' | 'briefing-on' | 'briefing-off') {
      input.authenticate();
      const current = await queryChoice();
      if (!current) throw new Error('Missing saved query');
      const form = new FormData();
      form.set('command', command);
      form.set('revision', current.revision);
      if (current.briefingConsent) form.set('briefingRevision', current.briefingConsent.revision);
      expect(await changeSavedNewsSearch(null, form)).toBe('Saved search settings updated.');
      return queryChoice();
    }
    async function scheduledQuery(day: number, slug: string, title: string) {
      expect(await runScheduleBatch(schedules!, 'UTC', { now: clock(day) })).toEqual([]);
      const now = new Date(+clock(day) + 15 * 60_000);
      vi.setSystemTime(now);
      const [fired] = await runScheduleBatch(schedules!, 'UTC', { now });
      expect(fired?.schedule).toBe(persistence.SAVED_NEWS_SEARCH);
      if (!fired) throw new Error('Missing B7 occurrence');
      const url = new URL(slug, endpoint).href;
      fixture.search.mockResolvedValueOnce(Response.json({ web: { results: [{ url, title }] } }));
      fixture.article.mockResolvedValueOnce(feedResponse('Fictional source article read by B7'));
      expect(await executeAgentTask(deps, fired.taskId)).toMatchObject({
        outcome: 'done',
        detail: 'Read one article from the saved news search.',
      });
      const task = await tasks?.getTask(fired.taskId);
      const occurrence = persistence.savedNewsSearchOccurrence(task?.trigger);
      const consent = (await queryChoice())?.briefingConsent;
      expect(occurrence?.newsBriefingConsentRevision).toBe(
        consent?.enabled ? consent.revision : undefined,
      );
      const calls = deps.persistence?.toolExecution;
      const read = (step: number) =>
        calls?.findByModelToolCallId?.(agentId, fired.taskId, `${fired.taskId}:saved-news:${step}`);
      const [search, article] = await Promise.all([read(1), read(2)]);
      expect(search).toMatchObject({
        toolCall: { status: 'succeeded', args: { query, count: 2 } },
      });
      expect(article).toMatchObject({ toolCall: { status: 'succeeded', args: { url } } });
      const request = fixture.search.mock.calls.at(-1)?.[0];
      expect(new URL(request).searchParams.get('q')).toBe(query);
      expect(fixture.article.mock.calls.at(-1)).toEqual([url]);
      return {
        url,
        title,
        searchTaskId: fired.taskId,
        searchReceipt: search?.toolCall.id,
        articleReceipt: article?.toolCall.id,
        scheduledAt: now,
        consentRevision: occurrence?.newsBriefingConsentRevision,
      };
    }
    const providerCalls = () => ({
      query: fixture.search.mock.calls.length,
      article: fixture.article.mock.calls.length,
    });

    const readOnly = await queryAction('enable');
    expect(readOnly).toMatchObject({ enabled: true, query });
    expect(readOnly?.briefingConsent).toBeUndefined();
    expect(await input.settingsPage()).toContain(
      'Include a matching article in my next morning briefing',
    );
    const legacyRead = await scheduledQuery(9, 'query-read-only', 'Robotics Read Only');
    const afterLegacyRead = providerCalls();
    const dispatchesAfterLegacyRead = dispatch.mock.calls.length;
    const quietTaskId = await scheduleDue(10);
    expect(await executeAgentTask(deps, quietTaskId)).toMatchObject({ outcome: 'done' });
    expect(await readPublication(quietTaskId)).toBeNull();
    const readOnlyCheckpoint = await readCheckpoint(quietTaskId, { kind: 'quiet' });
    expect(providerCalls()).toEqual(afterLegacyRead);
    expect(dispatch).toHaveBeenCalledTimes(dispatchesAfterLegacyRead);
    expect(statuses).toHaveLength(10);

    const searchSchedule = () => schedules?.getByName(agentId, persistence.SAVED_NEWS_SEARCH);
    const beforeOptIn = await searchSchedule();
    const optedIn = await queryAction('briefing-on');
    expect(optedIn).toMatchObject({
      enabled: true,
      revision: readOnly?.revision,
      briefingConsent: { enabled: true, revision: expect.any(String) },
    });
    expect(await searchSchedule()).toMatchObject({
      nextRunAt: beforeOptIn?.nextRunAt,
      lastRunAt: beforeOptIn?.lastRunAt,
      enabled: true,
    });
    expect(await input.settingsPage()).toContain('Stop using this search in my briefing');
    const eligible = await scheduledQuery(10, 'query-positive', 'Robotics Harbor Exhibition');
    const afterEligibleRead = providerCalls();
    await resetSource();
    router.mockClear();
    notify.mockClear();
    const checkSearchActivity = async (createdAt: Date, authorityHeld: 0 | 1) => {
      if (!store) return;
      const checks = await firestore.readFirestoreMorningStackActivity(
        store,
        agentId,
        new Date(+createdAt + 1),
      );
      expect(
        checks.flatMap(({ counts }) => counts.filter(({ kind }) => kind === 'news-digest')),
      ).toEqual([{ kind: 'news-digest', source: 'query', produced: 1, authorityHeld }]);
    };
    const positiveId = await scheduleDue(11);
    fixture.get.mockResolvedValueOnce(feedResponse(rss()));
    expect(await executeAgentTask(deps, positiveId)).toMatchObject({ outcome: 'done' });
    const positive = await openSaved(positiveId, 'Opted-in query after empty RSS');
    await readCheckpoint(positiveId, { kind: 'delivered', messageId: positive.receipt.messageId });
    await checkSearchActivity(positive.receipt.createdAt, 0);
    expect(positive.stories).toEqual([
      {
        title: eligible.title,
        url: eligible.url,
        source: 'query',
        reason: { kind: 'topic', value: 'Robotics' },
      },
    ]);
    expect(positive.html).toContain('Matches your saved topic');
    expect(positive.html).toContain(`href="${eligible.url}"`);
    expect(positive.text).not.toContain(eligible.title);
    expect(statuses.slice(10)).toEqual([204, 200]);
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    const fetchesBeforeRetry = transport.mock.calls.length;
    await loseLease(positiveId, 'pending');
    expect(await executeAgentTask(deps, positiveId)).toMatchObject({ outcome: 'done' });
    await checkSearchActivity(positive.receipt.createdAt, 0);
    expect(await openSaved(positiveId)).toEqual(positive);
    expect(transport).toHaveBeenCalledTimes(fetchesBeforeRetry);
    expect(providerCalls()).toEqual(afterEligibleRead);
    expect(fixture.get).toHaveBeenCalledTimes(11);

    expect(await act('disable', await savedRevision())).toEqual({
      message: 'This whole feed is muted.',
    });
    const repeat = await scheduledQuery(11, 'query-positive', 'Robotics Harbor Exhibition again');
    const afterRepeatRead = providerCalls();
    const repeatTaskId = await scheduleDue(12);
    expect(await executeAgentTask(deps, repeatTaskId)).toMatchObject({ outcome: 'done' });
    expect(await readPublication(repeatTaskId)).toBeNull();
    expect(providerCalls()).toEqual(afterRepeatRead);
    expect(statuses.at(-1)).toBe(204);

    const queryOnly = await scheduledQuery(12, 'query-only', 'Robotics West Exhibition');
    const afterQueryOnlyRead = providerCalls();
    const queryOnlyId = await scheduleDue(13);
    expect(await executeAgentTask(deps, queryOnlyId)).toMatchObject({ outcome: 'done' });
    const queryOnlyCard = await openSaved(queryOnlyId, 'Opted-in query with RSS off');
    expect(queryOnlyCard.stories).toEqual([
      {
        title: queryOnly.title,
        url: queryOnly.url,
        source: 'query',
        reason: { kind: 'topic', value: 'Robotics' },
      },
    ]);
    expect(queryOnlyCard.html).toContain(`href="${queryOnly.url}"`);
    const queryOnlyCheckpoint = await readCheckpoint(queryOnlyId, {
      kind: 'delivered',
      messageId: queryOnlyCard.receipt.messageId,
    });
    expect(providerCalls()).toEqual(afterQueryOnlyRead);

    const revoked = await scheduledQuery(13, 'query-withdrawal', 'Robotics South Exhibition');
    const afterRevokedRead = providerCalls();
    const revokeId = await scheduleDue(14);
    const attentionId = await addAttention(14);
    mutateAfterRead = async () => {
      const scheduleBeforeStop = await searchSchedule();
      expect(await queryAction('briefing-off')).toMatchObject({
        enabled: true,
        revision: readOnly?.revision,
        briefingConsent: { enabled: false },
      });
      expect(await searchSchedule()).toMatchObject({
        nextRunAt: scheduleBeforeStop?.nextRunAt,
        lastRunAt: scheduleBeforeStop?.lastRunAt,
        enabled: true,
      });
    };
    expect(await executeAgentTask(deps, revokeId)).toMatchObject({ outcome: 'done' });
    const withdrawn = await openSaved(revokeId, 'Query withdrawn after evidence read');
    await checkSearchActivity(withdrawn.receipt.createdAt, 1);
    expect(withdrawn.stories).toEqual([]);
    expect(await readNewsMetrics(revokeId, withdrawn.receipt)).toEqual({
      delivery: undefined,
      cost: undefined,
    });
    expect(withdrawn.html).toContain('Independent reminder 14');
    expect(withdrawn.html).not.toContain(revoked.title);
    expect(withdrawn.html).not.toContain(revoked.url);
    expect(providerCalls()).toEqual(afterRevokedRead);
    const withdrawalNotices = notify.mock.calls.filter(([notice]) => notice.taskId === revokeId);
    expect(withdrawalNotices).toHaveLength(1);
    expect(withdrawalNotices[0]?.[0]).toMatchObject({
      savedMessageTarget: {
        kind: 'briefing',
        agentId,
        conversationId: withdrawn.receipt.conversationId,
        messageId: withdrawn.receipt.messageId,
      },
    });
    expect(JSON.stringify(withdrawalNotices)).not.toContain(revoked.title);
    expect(JSON.stringify(withdrawalNotices)).not.toContain(revoked.url);
    await finishAttention(attentionId);
    mutateAfterRead = undefined;

    const readWhileOff = await scheduledQuery(14, 'query-while-off', 'Robotics East Exhibition');
    const afterReadWhileOff = providerCalls();
    const reenabled = await queryAction('briefing-on');
    expect(reenabled?.briefingConsent?.revision).not.toBe(optedIn?.briefingConsent?.revision);
    const reenabledTaskId = await scheduleDue(15);
    expect(await executeAgentTask(deps, reenabledTaskId)).toMatchObject({ outcome: 'done' });
    expect(await readPublication(reenabledTaskId)).toBeNull();
    const reenabledCheckpoint = await readCheckpoint(reenabledTaskId, { kind: 'quiet' });
    expect(providerCalls()).toEqual(afterReadWhileOff);
    expect(fixture.get).toHaveBeenCalledTimes(11);
    expect(completedWithdrawals).toBe(6);
    expect(statuses.slice(10)).toEqual([204, 200, 204, 200, 200, 204]);

    const queryAnchor = {
      messageId: queryOnlyCard.receipt.messageId,
      conversationId: queryOnlyCard.receipt.conversationId,
      index: 0,
    };
    const beforeQueryFeedback = providerCalls();
    expect(
      await newsStoryFeedbackAction(queryAnchor, {
        command: 'mute-topic',
        revision: await savedRevision(),
      }),
    ).toMatchObject({
      saved: true,
      choices: expect.arrayContaining([{ command: 'mute-topic', active: true }]),
    });
    expect(providerCalls()).toEqual(beforeQueryFeedback);
    const queryFeedback = (await (await newsSettingsService()).view()).feedback;
    const queryMute = queryFeedback.find(
      (choice) => choice.kind === 'topic' && choice.label === 'Robotics',
    );
    expect(queryMute).toBeDefined();
    expect(await input.settingsPage()).toContain('Muted topic');

    const mutedSource = await scheduledQuery(15, 'query-feedback', 'Robotics Concert');
    const afterMutedRead = providerCalls();
    const mutedQueryId = await scheduleDue(16);
    expect(await executeAgentTask(deps, mutedQueryId)).toMatchObject({ outcome: 'done' });
    expect(await readPublication(mutedQueryId)).toBeNull();
    const mutedQueryCheckpoint = await readCheckpoint(mutedQueryId, { kind: 'quiet' });
    expect(providerCalls()).toEqual(afterMutedRead);
    if (!queryMute) throw new Error('Missing query topic mute receipt');
    expect(await act('undo-feedback', await savedRevision(), { key: queryMute.key })).toEqual({
      message: 'News settings saved.',
    });
    const restoredSource = await scheduledQuery(16, 'query-feedback', 'Robotics Concert');
    const afterRestoredRead = providerCalls();
    const restoredQueryId = await scheduleDue(17);
    rankedStart = new Date(clock(17).getTime() + 90 * 60_000);
    const independent = await addAttention(17);
    const [{ capturePush, replayAmbientSleepAdmission }, { notifyOwnerByPush }, { GET: openChat }] =
      await Promise.all([
        import('../../../agent/src/capture-push.fixture'),
        import('../../../../packages/modules/src/push/channel'),
        import('../api/mobile/v1/chats/[id]/route'),
      ]);
    const sent: string[] = [];
    const apns = capturePush(sent);
    const notificationOutbox = deps.persistence?.notificationOutbox;
    if (!notificationOutbox) throw new Error('Missing fixture notification outbox');
    notify.mockImplementationOnce((notice) =>
      notifyOwnerByPush(
        {
          apns,
          owner: async () => ({ id: agentId, name: 'Synthetic owner' }),
          devices: {
            listActive: async () => [{ token: 'synthetic-news-phone', environment: 'sandbox' }],
            invalidate: async () => {},
          },
          notificationOutbox,
          admitAmbientSleepWindow: replayAmbientSleepAdmission(
            deps.persistence?.nudgePolicy,
            { id: agentId, timezone: 'UTC' },
            () => new Date(),
          ),
        },
        notice,
      ),
    );
    expect(await executeAgentTask(deps, restoredQueryId)).toMatchObject({ outcome: 'done' });
    const restoredQuery = await openSaved(restoredQueryId, 'Query topic mute undone');
    expect(restoredQuery.stories).toEqual([
      {
        title: restoredSource.title,
        url: restoredSource.url,
        source: 'query',
        reason: { kind: 'topic', value: 'Robotics' },
      },
    ]);
    expect(await openSaved(queryOnlyId)).toEqual(queryOnlyCard);
    expect(providerCalls()).toEqual(afterRestoredRead);
    expect(restoredQuery.receipt.morningStackCount).toBe(1);
    expect(await readNewsMetrics(restoredQueryId, restoredQuery.receipt)).toEqual(newsMetrics);
    if (store) {
      const { pulseCardRatingAction } = await import('../chat/pulse-rating-actions');
      const target = newsRatingTarget(restoredQueryId, restoredQuery.receipt);
      expect(
        await pulseCardRatingAction({
          ...target,
          cardId: persistence.newsDigestMomentKey(firstId),
        }),
      ).toBeNull();
      const ratingDoc = store.doc('pulseCardRatings', target.messageId);
      const original = (await ratingDoc.get()).get('cards') as {
        cardId: string;
        revision: number;
        verdict: string | null;
      }[];
      expect(original).toHaveLength(2);
      const sibling = original.find((card) => card.cardId !== target.cardId);
      if (!sibling) throw new Error('Missing ranked rating beside Personal news');
      const { GET: readMobileRating, POST: saveMobileRating } = await import(
        '../api/mobile/v1/chat/pulse-rating/route'
      );
      const ratingURL = new URL('/api/mobile/v1/chat/pulse-rating', origin);
      ratingURL.search = new URLSearchParams(target).toString();
      input.authenticate();
      const mobileHeaders = { authorization: `Bearer ${newsMobileFixtureBearer}` };
      const before = await readMobileRating(new Request(ratingURL, { headers: mobileHeaders }));
      expect(before.status).toBe(200);
      expect(await before.json()).toEqual({
        receipt: { revision: 0, verdict: null },
        conflict: false,
      });

      const choice = { verdict: 'useful', expectedRevision: 0, operationId: randomUUID() };
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await saveMobileRating(
          new Request(ratingURL, {
            method: 'POST',
            headers: { ...mobileHeaders, 'content-type': 'application/json' },
            body: JSON.stringify(choice),
          }),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          receipt: { revision: 1, verdict: 'useful' },
          conflict: false,
        });
      }
      const reopened = await readMobileRating(new Request(ratingURL, { headers: mobileHeaders }));
      expect(reopened.status).toBe(200);
      expect(await reopened.json()).toEqual({
        receipt: { revision: 1, verdict: 'useful' },
        conflict: false,
      });
      expect(await pulseCardRatingAction({ ...target, cardId: sibling.cardId })).toEqual({
        receipt: { revision: 0, verdict: null },
        conflict: false,
      });
      const count = await readNewsRatingCount(new Date(+restoredQuery.receipt.createdAt + 60_000));
      expect(count).toEqual({ label: 'Personal news', eligible: 1, rated: 1, useful: 1 });
    }
    expect(restoredQuery.html).toContain(rankedTitle);
    expect(restoredQuery.html).toContain('Independent reminder 17');
    expect(sent).toHaveLength(1);
    const envelope = sent[0];
    if (!envelope) throw new Error('Missing mixed briefing push');
    const wire = JSON.parse(envelope);
    const mixedMessageId = restoredQuery.receipt.messageId;
    expect(wire).toMatchObject({
      aps: { category: 'ASSISTANT_UPDATE' },
      route: 'chat',
      agentId,
      conversationId: restoredQuery.receipt.conversationId,
      messageId: mixedMessageId,
      messageKind: 'briefing',
    });
    expect(wire.shipmentCardId).toBeUndefined();
    expect(wire.snoozeOperationId).toBeUndefined();
    expect(envelope).not.toContain(restoredSource.title);
    expect(envelope).not.toContain(restoredSource.url);
    const chatUrl = new URL(`/api/mobile/v1/chats/${wire.conversationId}`, origin);
    chatUrl.search = new URLSearchParams({
      messageKind: wire.messageKind,
      agentId: wire.agentId,
      messageId: wire.messageId,
    }).toString();
    input.authenticate();
    const response = await openChat(
      new Request(chatUrl, { headers: { 'x-assistant-card-schema': '1' } }),
      { params: Promise.resolve({ id: wire.conversationId }) },
    );
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.notificationMessageId).toBe(mixedMessageId);
    const opened = view.messages.find((message: { id: string }) => message.id === mixedMessageId);
    expect(persistence.savedNewsStories(opened?.parts)).toEqual(restoredQuery.stories);
    if (store)
      expect(opened?.parts).toContainEqual({
        type: 'data-card',
        data: expect.objectContaining({
          kind: 'briefing',
          newsDigestRatingId: persistence.newsDigestMomentKey(restoredQueryId),
        }),
      });
    expect(opened?.parts).toContainEqual({
      type: 'data-card',
      data: expect.objectContaining({
        kind: 'proactive-alert',
        id: expect.stringMatching(/^morning-calendar:/),
        category: 'calendar',
        title: rankedTitle,
      }),
    });
    expect(JSON.stringify(opened?.parts)).toContain('Independent reminder 17');
    const mixedReadsBeforeReplay = transport.mock.calls.length;
    await loseLease(restoredQueryId, 'pending');
    expect(await executeAgentTask(deps, restoredQueryId)).toMatchObject({ outcome: 'done' });
    expect(await openSaved(restoredQueryId)).toEqual(restoredQuery);
    expect(notify.mock.calls.filter(([notice]) => notice.taskId === restoredQueryId)).toHaveLength(
      1,
    );
    expect(transport.mock.calls).toHaveLength(mixedReadsBeforeReplay);
    expect(providerCalls()).toEqual(afterRestoredRead);
    await finishAttention(independent);
    const { forgetLongTermMemoryAction } = await import('../profile/actions');
    await forgetLongTermMemoryAction();
    const afterErasure = await (await newsSettingsService()).view();
    expect(afterErasure).toMatchObject({
      feedback: [],
      topics: [],
      places: [],
      feedUrl: null,
      revision: null,
    });
    if (db) {
      expect(
        await db
          .select()
          .from(postgres.newsFeedback)
          .where(eq(postgres.newsFeedback.agentId, agentId)),
      ).toEqual([]);
    } else if (store) {
      expect((await store.doc('newsFeedback', agentId).get()).exists).toBe(false);
      expect((await store.doc('newsProfiles', agentId).get()).exists).toBe(false);
    }
    const evidencePath = process.env.D11_SCHEDULED_EVIDENCE_DIR;
    if (evidencePath) {
      await writeFile(
        join(evidencePath, `${input.driver}-messages.json`),
        JSON.stringify(messageEvidence, null, 2),
      );
      await writeFile(
        join(evidencePath, `${input.driver}-query-briefing.json`),
        JSON.stringify(
          {
            readOnly: { ...legacyRead, quietTaskId, checkpoint: readOnlyCheckpoint },
            optedIn,
            eligible,
            publication: positive.receipt,
            afterRetry: positive.receipt,
            repeat: { ...repeat, quietTaskId: repeatTaskId },
            queryOnly: {
              ...queryOnly,
              publication: queryOnlyCard.receipt,
              checkpoint: queryOnlyCheckpoint,
            },
            withdrawn: { ...revoked, publication: withdrawn.receipt },
            mixedNotification: {
              payload: wire,
              openedMessageId: view.notificationMessageId,
              rankedCards: restoredQuery.receipt.morningStackCount,
              rankedTitle,
            },
            reenabled: { ...readWhileOff, checkpoint: reenabledCheckpoint },
            feedback: {
              muted: { ...mutedSource, checkpoint: mutedQueryCheckpoint },
              undone: { ...restoredSource, publication: restoredQuery.receipt },
            },
            providerCalls: providerCalls(),
          },
          null,
          2,
        ),
      );
    }
  } finally {
    vi.useRealTimers();
    transport.mockRestore();
    router.mockRestore();
    notify.mockRestore();
    dispatch.mockRestore();
    calendarApi.mockRestore();
    calendarConfigured.mockRestore();
  }
}
