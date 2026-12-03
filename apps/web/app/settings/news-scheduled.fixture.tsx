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

const serviceSecret = 'synthetic-d11-briefing-service-secret';
const internalEndpoint = `${origin}/api/internal/briefing-news`;
const newsFields = {
  topics: 'Robotics',
  places: 'Harbor Vale\nNorth Reach',
  feedUrl: endpoint,
};

export async function qualifyScheduledNews(input: {
  fixture: { get: ReturnType<typeof vi.fn>; omitFeeds: boolean };
  ownerSecret: string;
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
  const { db, store, agentId, act, savedRevision, fixture, ownerSecret } = input;
  const [
    { buildDeps },
    { executeAgentTask },
    { runScheduleBatch },
    postgres,
    firestore,
    persistence,
    { POST },
    { ResponseCards, responseCardPayloads, rendersAllCards },
    { eq },
  ] = await Promise.all([
    import('../../../agent/src/deps'),
    import('../../../agent/src/task-runner'),
    import('@assistant/core/workflow/schedules'),
    import('@assistant/db'),
    import('@assistant/firestore'),
    import('@assistant/persistence'),
    import('../api/internal/briefing-news/route'),
    import('../chat/[id]/response-card'),
    import('drizzle-orm'),
  ]);

  vi.stubEnv('WEB_URL', origin);
  vi.stubEnv('NEWS_BRIEFING_SERVICE_SECRET', serviceSecret);
  vi.stubEnv('AUTH_SECRET', '');
  input.resetConfig();
  const deps = buildDeps();
  expect(deps.config.AUTH_SECRET).toBe('');
  vi.stubEnv('AUTH_SECRET', ownerSecret);
  input.resetConfig();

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
  const clock = (day: number) => new Date(Date.UTC(2026, 10, 27 + day, 8));
  // Arm the ordinary seeded daily briefing. The following days are advanced by the scheduler itself.
  const template = { type: 'scheduled', job: 'briefing.compose', instruction: 'Daily briefing' };
  const schedule = await schedules.ensure({
    agentId,
    name: persistence.DAILY_BRIEFING,
    cron: '0 8 * * *',
    taskTemplate: template,
    enabled: true,
    nextRunAt: clock(0),
  });
  if (db) {
    await db
      .update(postgres.schedules)
      .set({
        enabled: true,
        cron: '0 8 * * *',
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
  async function openSaved(taskId: string, name?: string) {
    const receipt = db
      ? await postgres.readPostgresSavedBriefing(db, agentId, taskId)
      : await notices?.readBriefingPublication?.(agentId, taskId);
    if (!receipt) {
      const row = await tasks?.getTask(taskId);
      throw new Error(`No canonical briefing publication for ${name}: ${row?.progress}`);
    }
    const rows = db
      ? await db.select().from(postgres.messages).where(eq(postgres.messages.taskId, taskId))
      : (await store!.collection('messages').where('taskId', '==', taskId).get()).docs.map(
          (doc) => doc.data() as Records['messages'],
        );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: receipt.messageId,
      conversationId: receipt.conversationId,
      role: 'assistant',
    });
    const cards = responseCardPayloads(rows[0]?.parts as unknown[]);
    expect(rendersAllCards(cards)).toBe(true);
    const html = await new Response(
      await renderToReadableStream(<ResponseCards cards={cards} timeZone="UTC" />),
    ).text();
    const stories = persistence.savedNewsStories(rows[0]?.parts);
    if (name) messageEvidence.push({ name, taskId, ...receipt, stories, html });
    return { receipt, html, stories, text: rows[0]?.text };
  }
  async function loseLease(taskId: string, status: 'pending' | 'running') {
    const update =
      status === 'running'
        ? { status, lockedUntil: new Date(0) }
        : { status, lockedUntil: null, leaseToken: null };
    if (db) await db.update(postgres.tasks).set(update).where(eq(postgres.tasks.id, taskId));
    else await store!.doc('tasks', taskId).update(update);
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
    expect(first.html).toContain('https://harbor-vale.invalid/library');
    expect(first.text).not.toContain('Harbor Vale Library');
    expect(fixture.get).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    // Simulate completion being lost after the append, forcing an actual reclaimed worker replay.
    await loseLease(firstId, 'pending');
    expect(await executeAgentTask(deps, firstId)).toMatchObject({ outcome: 'done' });
    expect(await openSaved(firstId)).toEqual(first);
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
      const attention = {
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
      else {
        const id = randomUUID();
        await store!
          .doc('tasks', id)
          .set({ id, ...attention, lockedUntil: null, archivedAt: null });
      }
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
      expect(saved.html).toContain(`Independent reminder ${day}`);
      expect(saved.html).not.toContain(`Robotics Race ${day}`);
      expect(JSON.stringify(router.mock.calls)).not.toContain('Robotics Race');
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
          ...Array.from({ length: 5 }, (_, i) =>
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
    const attention = {
      agentId,
      type: 'adhoc',
      trust: 'owner',
      status: 'needs_attention',
      title: 'Independent item after feedback',
      progress: 'Review due.',
      updatedAt: clock(9),
      createdAt: clock(9),
    };
    if (db) await db.insert(postgres.tasks).values(attention);
    else {
      const id = randomUUID();
      await store!.doc('tasks', id).set({ id, ...attention, lockedUntil: null, archivedAt: null });
    }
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
    expect(race.html).toContain('Independent item after feedback');
    expect(completedWithdrawals).toBe(5);
    expect(statuses).toEqual(Array(10).fill(200));
    expect(fixture.get.mock.calls.map(([url]) => url)).toEqual(Array(10).fill(endpoint));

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
    if (evidencePath)
      await writeFile(
        join(evidencePath, `${input.driver}-messages.json`),
        JSON.stringify(messageEvidence, null, 2),
      );
  } finally {
    vi.useRealTimers();
    transport.mockRestore();
    router.mockRestore();
    notify.mockRestore();
    dispatch.mockRestore();
  }
}
