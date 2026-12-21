import { createHash, randomUUID } from 'node:crypto';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { type ExecutorDeps, executeTask, runBriefing, runDueSchedules } from '@assistant/core';
import type { Db } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreMorningSuggestionRatingRepository,
  FirestoreScheduleRepository,
  FirestoreSuggestionDecisionRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  readFirestoreMorningStackActivity,
  suggestionIdFor,
} from '@assistant/firestore';
import type { ExecutionPersistence } from '@assistant/persistence';
import {
  briefingMessageKey,
  emailBookingKey,
  emailBookingOccurrenceId,
  isMorningSuggestionKind,
  savedScheduledPublicationClaims,
} from '@assistant/persistence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactChatMessageParts } from '../../../packages/core/src/chat-card.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ToolDispatcher } from '../../../packages/tools/src/dispatcher.js';
import { registerAccountAwareCalendarTools } from '../../../packages/tools/src/google/calendar-connection.js';
import { GoogleClient } from '../../../packages/tools/src/google/client.js';
import { ToolRegistry } from '../../../packages/tools/src/registry.js';

const HOUR = 3_600_000;
const SPACE = { provider: 'synthetic', model: 'briefing-fixture', dimensions: 1536, revision: '1' };

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore daily briefing job', () => {
  const agentId = randomUUID();
  let store: InstallationStore;
  let persistence: ExecutionPersistence;
  let deps: ExecutorDeps;
  let prompts: string[];
  const now = Date.now();
  const hoursAgo = (hours: number) => new Date(now - hours * HOUR);

  beforeEach(async () => {
    store = emulatorStore();
    prompts = [];
    const unavailable = (name: string) =>
      new Proxy(
        {},
        {
          get: (_target, property) => {
            throw new Error(`Unexpected ${name} access: ${String(property)}`);
          },
        },
      );
    persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
    const router = {
      async object(_role: string, input: { prompt: string }) {
        prompts.push(input.prompt);
        return {
          ok: true,
          modelId: 'fixture',
          degraded: false,
          object: { lead: 'A dentist visit is coming up and one approval is waiting.' },
        };
      },
    };
    deps = {
      db: unavailable('db') as Db,
      router: router as unknown as ExecutorDeps['router'],
      dispatcher: {
        toolDefs: () => [],
      } as unknown as ExecutorDeps['dispatcher'],
      calendarReader: async () => ({ complete: true, events: [] }),
      persistence,
    };
    await store.doc('agents', agentId).set(
      encodeRecord({
        id: agentId,
        name: 'Ada',
        email: 'ada@assistant.test',
        timezone: 'UTC',
        createdAt: hoursAgo(1000),
        updatedAt: hoursAgo(1000),
      }),
    );
  });

  afterEach(async () => {
    await disposeStore(store);
  });

  async function put(collection: string, row: Record<string, unknown> & { id: string }) {
    await store.doc(collection, row.id).set(encodeRecord(row));
    return row.id;
  }

  async function task(input: {
    status: string;
    hours: number;
    archived?: boolean;
    agent?: string;
    title?: string;
  }) {
    return put('tasks', {
      id: randomUUID(),
      agentId: input.agent ?? agentId,
      type: 'adhoc',
      trust: 'owner',
      status: input.status,
      title: input.title ?? null,
      progress: `Stopped: ${input.title ?? 'work'} needs a decision`,
      archivedAt: input.archived ? hoursAgo(1) : null,
      createdAt: hoursAgo(input.hours + 1),
      updatedAt: hoursAgo(input.hours),
    });
  }

  async function seedBooking(allDay = true) {
    const inTwoDays = new Date(now + 48 * HOUR).toISOString();
    const bookingIdentity = 'dentist-cleaning-appointment';
    const bookingKey = emailBookingKey(agentId, bookingIdentity);
    const bookingId = emailBookingOccurrenceId(agentId, bookingKey);
    const bookingSource = 'gmail:mail-dentist';
    await put('emailIngest', {
      id: randomUUID(),
      agentId,
      channelMessageId: bookingSource,
      category: 'appointment',
      importance: 4,
      fromEmail: 'front-desk@dentist.test',
      fromName: 'Dentist',
      subject: 'Your cleaning appointment',
      dates: [{ iso: inTwoDays, what: 'Dental cleaning' }],
      createdAt: hoursAgo(3),
      updatedAt: hoursAgo(3),
    });
    const booking = store.doc('emailBookingOccurrences', bookingId);
    await booking.set(
      encodeRecord({
        id: booking.id,
        agentId,
        bookingKey,
        lifecycle: 'confirmed',
        dates: [
          {
            iso: inTwoDays,
            what: 'Dental cleaning',
            dateRole: 'event_start',
            ...(allDay ? { precision: 'date', civilDate: inTwoDays.slice(0, 10) } : {}),
            lifecycle: 'confirmed',
            bookingIdentity,
          },
        ],
        sourceChannelMessageId: bookingSource,
        sourceReceivedAt: hoursAgo(3),
        sourceAuthenticated: true,
        version: 1,
        createdAt: hoursAgo(3),
        updatedAt: hoursAgo(3),
      }),
    );
    return { bookingKey, bookingId, start: allDay ? inTwoDays.slice(0, 10) : inTwoDays };
  }

  async function seedDay() {
    await seedBooking();
    await put('emailIngest', {
      id: randomUUID(),
      agentId,
      channelMessageId: 'mail-newsletter',
      category: 'newsletter',
      importance: 1,
      fromEmail: 'news@example.test',
      fromName: null,
      subject: 'Weekly digest',
      dates: [],
      createdAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
    });
    await put('emailIngest', {
      id: randomUUID(),
      agentId,
      channelMessageId: 'mail-old',
      category: 'personal',
      importance: 5,
      fromEmail: 'old@example.test',
      fromName: 'Old',
      subject: 'Outside the window',
      dates: [],
      createdAt: hoursAgo(30),
      updatedAt: hoursAgo(30),
    });

    await task({ status: 'needs_attention', hours: 4, title: 'Book flights' });
    await task({ status: 'needs_attention', hours: 4, title: 'Archived stall', archived: true });
    await task({ status: 'needs_attention', hours: 40, title: 'Stale stall' });
    await task({
      status: 'needs_attention',
      hours: 2,
      title: 'Foreign stall',
      agent: randomUUID(),
    });

    const ownTask = await task({ status: 'waiting_approval', hours: 1, title: 'Send the RSVP' });
    const foreignTask = await task({ status: 'waiting_approval', hours: 1, agent: randomUUID() });
    const approval = (taskId: string, shortCode: string, expiresInHours: number) =>
      put('approvals', {
        id: randomUUID(),
        taskId,
        status: 'pending',
        shortCode,
        summary: `Approve ${shortCode}`,
        expiresAt: new Date(now + expiresInHours * HOUR),
        requestedAt: hoursAgo(1),
      });
    await approval(ownTask, 'A7', 10);
    await approval(ownTask, 'B2', -1);
    await approval(foreignTask, 'C3', 10);

    await put('goals', {
      id: randomUUID(),
      agentId,
      title: 'Learn to sail',
      status: 'active',
      nextAction: 'Book a lesson',
      createdAt: hoursAgo(200),
      updatedAt: hoursAgo(5),
    });
    const watchId = await put('watches', {
      id: randomUUID(),
      agentId,
      name: 'Concert tickets',
      status: 'active',
      createdAt: hoursAgo(100),
      updatedAt: hoursAgo(100),
    });
    await put('watchFires', {
      id: randomUUID(),
      agentId,
      watchId,
      summary: 'Tickets went on sale',
      createdAt: hoursAgo(6),
    });
    await put('suggestions', {
      id: randomUUID(),
      agentId,
      status: 'pending',
      origin: 'watch',
      summary: 'Buy two tickets?',
      proposedAction: 'Buy two tickets',
      sourceRef: 'watch:tickets',
      conversationId: null,
      snoozedUntil: null,
      acceptedTaskId: null,
      expiresAt: new Date(now + 48 * HOUR),
      createdAt: hoursAgo(6),
      updatedAt: hoursAgo(6),
    });
    await put('suggestions', {
      id: randomUUID(),
      agentId,
      status: 'dismissed',
      origin: 'watch',
      summary: 'Dismissed idea',
      proposedAction: 'Nothing',
      sourceRef: 'watch:dismissed',
      conversationId: null,
      snoozedUntil: null,
      acceptedTaskId: null,
      expiresAt: new Date(now + 48 * HOUR),
      createdAt: hoursAgo(6),
      updatedAt: hoursAgo(6),
    });
  }

  async function runJob(): Promise<string | undefined> {
    const { task: created } = await persistence.tasks.createTask({
      agentId,
      type: 'scheduled',
      trust: 'assistant',
      trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
    });
    const result = await executeTask(deps, created.id);
    expect(result.outcome, result.detail).toBe('done');
    return result.detail;
  }

  async function notices() {
    const marker = await store.doc('notificationConversations', agentId).get();
    if (!marker.exists) return [];
    const rows = await store
      .collection('messages')
      .where('conversationId', '==', marker.get('conversationId'))
      .get();
    return rows.docs.map((doc) => doc.data());
  }

  it('posts the digest from the same inputs as PostgreSQL and proposes each upcoming date once', async () => {
    await seedDay();

    // The task detail is truncated, so only its start is compared.
    expect(await runJob()).toContain(
      'briefing: delivered — 1 mail highlight(s) of 2, 1 upcoming date(s), 1 suggestion(s), ' +
        '1 needing attention, 1 awaiting approval, 0 calendar event(s) (0 conflict(s), 0 salient), ' +
        '1 goal delta(s)',
    );
    const prompt = prompts[0] ?? '';
    expect(prompt).toContain('Your booking: "Booking update"');
    expect(prompt).not.toContain('Your cleaning appointment');
    expect(prompt).toContain('- Learn to sail (active) — next: Book a lesson');
    expect(prompt).toContain('- Concert tickets: Tickets went on sale');
    expect(prompt).toContain('- Book flights: Stopped: Book flights needs a decision');
    expect(prompt).toContain('- A7: Approve A7');
    expect(prompt).toContain('- Buy two tickets?');
    for (const excluded of [
      'Outside the window',
      'Archived stall',
      'Stale stall',
      'Foreign',
      'B2',
      'C3',
      'Dismissed idea',
    ])
      expect(prompt).not.toContain(excluded);

    const [notice] = await notices();
    expect(notice?.text).toMatch(/^Briefing: /);
    expect(notice?.text).not.toContain('A dentist visit is coming up');
    expect(notice?.text).toContain('Booking · [Open source message]');
    expect(notice?.text).not.toContain('Booking — from your booking');
    const parts = (notice?.parts ?? []) as Array<{ type: string; suggestionId?: string }>;
    const suggestionPart = parts.find((part) => part.type === 'suggestion');
    const bookingSourceRef = `booking:${emailBookingKey(agentId, 'dentist-cleaning-appointment')}:1:event_start:${new Date(now + 48 * HOUR).toISOString().slice(0, 10)}`;
    const suggestionId = suggestionIdFor(agentId, bookingSourceRef);
    expect(suggestionPart?.suggestionId).toBe(suggestionId);
    expect(suggestionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const suggestion = (await store.doc('suggestions', suggestionId).get()).data();
    expect(suggestion?.summary).toMatch(/^Add or update your booking for .+ on your calendar\?$/u);
    expect(suggestion?.summary).not.toMatch(/dentist|\d{4}-\d{2}-\d{2}/iu);
    expect(suggestion).toMatchObject({
      agentId,
      status: 'pending',
      origin: 'briefing',
      sourceRef: bookingSourceRef,
    });

    // The next day's run sees the same mail: the digest repeats, the question does not.
    expect(await runJob()).toContain('0 suggestion(s)');
    const suggestions = await store
      .collection('suggestions')
      .where('sourceRef', '==', bookingSourceRef)
      .get();
    expect(suggestions.size).toBe(1);
  });

  it.each([
    'approved',
    'approved timed',
    'denied',
    'booking changed',
    'unexpected attendee',
    'different date',
  ] as const)(
    'handles Add to calendar from the saved briefing when %s',
    async (disposition) => {
      const allDay = disposition !== 'approved timed';
      const { bookingKey, bookingId, start } = await seedBooking(allDay);
      await runJob();
      const [saved] = await notices();
      if (!saved) throw new Error('Missing saved briefing');
      const parts = compactChatMessageParts(saved.text, saved.parts) as Array<{
        type?: string;
        suggestionId?: string;
        actionLabel?: string;
        summary?: string;
      }>;
      const suggestion = parts.find(({ type }) => type === 'suggestion');
      if (!suggestion?.suggestionId) throw new Error('Missing saved Calendar proposal');
      expect(suggestion.actionLabel).toBe('Add to calendar');
      if (!allDay) {
        const when = new Intl.DateTimeFormat('en-US', {
          timeZone: 'UTC',
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'short',
        }).format(new Date(start));
        expect(suggestion.summary).toContain(when);
        expect(suggestion.summary).not.toContain(start);
      }

      const suggestions = new FirestoreSuggestionDecisionRepository(store, agentId);
      const accepted = await suggestions.decide(suggestion.suggestionId, 'accepted');
      if (!accepted.ok || !accepted.taskId) throw new Error('No task for the saved proposal');
      const taskId = accepted.taskId;
      expect(await suggestions.decide(suggestion.suggestionId, 'accepted')).toEqual(accepted);
      const primary = await store.doc('primaryConversations', agentId).get();
      expect(primary.exists).toBe(true);
      expect(await persistence.tasks.getTask(taskId)).toMatchObject({
        conversationId: primary.get('conversationId'),
        trigger: {
          payload: {
            suggestionId: suggestion.suggestionId,
            bookingOccurrence: { agentId, bookingKey, version: 1 },
          },
        },
      });

      const calendarId = 'owner-calendar@example.test';
      const connectionId = randomUUID();
      const client = new GoogleClient({
        clientId: 'calendar-fixture',
        clientSecret: 'fixture-only-calendar-secret',
        refreshToken: 'fixture-only',
      });
      const calendar = {
        summary: 'Booking',
        start,
        end: allDay
          ? new Date(Date.parse(start) + 24 * HOUR).toISOString().slice(0, 10)
          : new Date(Date.parse(start) + HOUR).toISOString(),
        allDay,
      };
      const writes: Array<Record<string, unknown>> = [];
      const readback = vi.fn();
      client.api = async (path, init) => {
        const url = new URL(path);
        expect(url.hostname).toBe('www.googleapis.com');
        const encodedId = encodeURIComponent(calendarId);
        if (url.pathname.endsWith('/calendarList/primary')) {
          return { id: calendarId, summary: 'Personal calendar', accessRole: 'owner' } as never;
        }
        if (init?.method === 'POST') {
          expect(url.pathname).toBe(`/calendar/v3/calendars/${encodedId}/events`);
          const event = JSON.parse(String(init.body)) as Record<string, unknown>;
          writes.push(event);
          return event as never;
        }
        const [event] = writes;
        expect(event).toBeDefined();
        expect(url.pathname).toBe(`/calendar/v3/calendars/${encodedId}/events/${event?.id}`);
        readback();
        return {
          ...event,
          status: 'confirmed',
          htmlLink: 'https://calendar.google.com/calendar/event?eid=synthetic',
        } as never;
      };
      const registry = registerAccountAwareCalendarTools(new ToolRegistry(), {
        client,
        botEmail: 'assistant@example.test',
        ownerEmail: 'ada@assistant.test',
        creationExecution: persistence.toolExecution,
        personalAccount: async () => ({
          client,
          connectionId,
          subject: 'calendar-fixture-subject',
          email: 'ada@assistant.test',
          calendarWrite: true,
        }),
      });
      const fixtureDeps: ExecutorDeps = {
        ...deps,
        dispatcher: new ToolDispatcher(
          deps.db,
          registry,
          persistence.toolExecution,
          persistence.costs,
          persistence.approvals,
          persistence.approvalPolicies,
        ),
        router: {
          object: async () => ({
            ok: true,
            object: { action: 'workflow', reasoning: '', steps: ['create event'], missingInfo: [] },
          }),
          step: vi
            .fn()
            .mockResolvedValueOnce({
              ok: true,
              modelId: 'fixture',
              text: '',
              toolCalls: [
                {
                  toolCallId: 'fixture-calendar-call',
                  toolName: 'calendar.create_event',
                  input: {
                    ...calendar,
                    ...(disposition === 'unexpected attendee'
                      ? { attendees: ['other@example.test'] }
                      : {}),
                    ...(disposition === 'different date'
                      ? {
                          start: calendar.end,
                          end: new Date(Date.parse(calendar.end) + 24 * HOUR)
                            .toISOString()
                            .slice(0, 10),
                        }
                      : {}),
                  },
                },
              ],
            })
            .mockResolvedValue({
              ok: true,
              modelId: 'fixture',
              text: 'Calendar review complete.',
              toolCalls: [],
            }),
          embed: async (texts: string[]) => texts.map(() => Array(1536).fill(0.01)),
          embeddingSpace: async () => SPACE,
        } as unknown as ExecutorDeps['router'],
      };

      const dispatch = vi.spyOn(fixtureDeps.dispatcher, 'dispatch');
      const prepared = await executeTask(fixtureDeps, taskId);
      const [gate] = await Promise.all(dispatch.mock.results.map(({ value }) => value));
      if (disposition === 'unexpected attendee' || disposition === 'different date') {
        expect(gate).toMatchObject({ kind: 'rejected' });
        expect(writes).toHaveLength(0);
        return;
      }
      expect(prepared.outcome, JSON.stringify(gate)).toBe('parked');
      const inbox = await persistence.approvals.listInbox(agentId, { now: new Date() });
      const pending = inbox.pending.find(({ approval }) => approval.taskId === taskId);
      if (!pending) throw new Error('Missing approval for the exact saved proposal');
      expect(pending.toolName).toBe('calendar.create_event');
      expect(pending.approval.summary).toContain(
        `${calendar.summary}" on Personal calendar (${calendarId}), personal account ada@assistant.test; ${calendar.start} to ${calendar.end}; attendees: none`,
      );
      expect(writes).toHaveLength(0);
      expect(
        await persistence.emailSync?.isBookingOccurrenceCurrent({
          agentId,
          bookingKey,
          expectedVersion: 1,
          allowedLifecycle: ['confirmed', 'rescheduled'],
        }),
      ).toBe(true);

      if (disposition === 'booking changed') {
        await store.doc('emailBookingOccurrences', bookingId).update({
          lifecycle: 'cancelled',
          version: 2,
        });
      }
      expect(
        await persistence.approvals.resolve({
          approvalId: pending.approval.id,
          expectedAgentId: agentId,
          decision: disposition === 'denied' ? 'denied' : 'approved',
          via: 'web',
          deferNotification: true,
        }),
      ).toMatchObject({ ok: true });
      const finished = await executeTask(fixtureDeps, taskId);
      const resolvedCalls = await store.collection('toolCalls').where('taskId', '==', taskId).get();
      const [receipt] = resolvedCalls.docs;
      expect(resolvedCalls.size).toBe(1);
      expect(await suggestions.decide(suggestion.suggestionId, 'accepted')).toEqual(accepted);
      const approved = disposition === 'approved' || disposition === 'approved timed';
      expect(writes, JSON.stringify({ finished, error: receipt?.get('error') })).toHaveLength(
        approved ? 1 : 0,
      );
      expect(readback).toHaveBeenCalledTimes(approved ? 1 : 0);
      if (approved) {
        expect(receipt?.get('status')).toBe('succeeded');
        expect(receipt?.get('result')).toMatchObject({
          sameOperationReadback: true,
          calendarId,
          invited: [],
        });
        expect(writes[0]).toMatchObject({
          summary: calendar.summary,
          start: allDay ? { date: calendar.start } : { dateTime: calendar.start },
          end: allDay ? { date: calendar.end } : { dateTime: calendar.end },
        });
        expect(writes[0]?.attendees ?? []).toEqual([]);
      }
      if (disposition === 'booking changed') {
        expect(receipt?.get('status')).toBe('failed');
        expect(receipt?.get('error')).toContain(
          'booking changed after the suggestion was accepted',
        );
      }
    },
    30_000,
  );

  it('checks briefing sharing after composition and stores only the authorized reference', async () => {
    await seedDay();
    const sharedCalendarReference =
      'https://assistant.example.test/api/household-calendar-sharing?view=briefing&ref=synthetic';
    let authorized = true;
    const object = deps.router.object.bind(deps.router);
    let withdrawDuringCompose = false;
    deps.router.object = (...args) => {
      if (withdrawDuringCompose) authorized = false;
      return object(...args);
    };
    const uses: string[] = [];
    deps.householdCalendarLink = async ({ agentId: audience, use, timeMin, timeMax }) => {
      expect(audience).toBe(agentId);
      expect(Date.parse(timeMax)).toBeGreaterThan(Date.parse(timeMin));
      uses.push(use);
      return authorized ? sharedCalendarReference : null;
    };

    expect(await runJob()).toContain('briefing: delivered');
    const [shared] = await notices();
    expect(JSON.stringify(shared?.parts)).toContain(sharedCalendarReference);
    expect(shared?.text).not.toContain(sharedCalendarReference);

    withdrawDuringCompose = true;
    expect(await runJob()).toContain('briefing: delivered');
    const afterWithdrawal = (await notices()).find(({ id }) => id !== shared?.id);
    expect(afterWithdrawal).toBeDefined();
    expect(JSON.stringify(afterWithdrawal?.parts)).not.toContain(sharedCalendarReference);
    expect(uses).toEqual(['briefing', 'briefing']);
    expect(prompts.join(' ')).not.toContain(sharedCalendarReference);
  });

  it('delivers personal dates and older promises even without new mail or calendar news', async () => {
    const contactId = await put('contacts', { id: randomUUID(), agentId, name: 'Family member' });
    const date = new Date(now);
    const occasion = {
      agentId,
      contactId,
      kind: 'birthday',
      label: '',
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      year: 1980,
      recurrence: 'annual',
      leadDays: 7,
      notes: '',
      originTrust: 'owner',
      quarantined: false,
      ownerConfirmed: true,
    };
    await put('occasions', { ...occasion, id: randomUUID() });
    await put('occasions', {
      ...occasion,
      id: randomUUID(),
      label: 'Unverified date',
      quarantined: true,
    });
    const conversationId = await put('conversations', { id: randomUUID(), agentId, metadata: {} });
    const promise = {
      agentId,
      conversationId,
      sourceMessageId: null,
      title: 'Return the school form',
      kind: 'promise',
      status: 'open',
      resolvedAt: null,
      snoozedUntil: null,
      dueAt: null,
      updatedAt: hoursAgo(24 * 10),
      createdAt: hoursAgo(24 * 10),
    };
    await put('commitments', { ...promise, id: randomUUID() });
    await put('commitments', {
      ...promise,
      id: randomUUID(),
      title: 'Resolved promise',
      status: 'resolved',
      resolvedAt: hoursAgo(1),
    });
    const result = await runBriefing(deps, { agentId, now: new Date(now) });
    expect(result).toMatchObject({ delivered: true, personalOccasions: 1, openCommitments: 1 });
    const [notice] = await notices();
    expect(notice?.text).toContain('Family member');
    expect(notice?.text).toContain('Return the school form');
    expect(notice?.text).not.toContain('Unverified date');
    expect(notice?.text).not.toContain('Resolved promise');
  });

  it('surfaces admitted direct mail before independent observer effects finish', async () => {
    await put('emailIngest', {
      id: randomUUID(),
      agentId,
      channelMessageId: 'gmail:school-deadline',
      subject: 'Return the school form',
      fromEmail: 'school@example.test',
      importance: 4,
      category: 'commitment',
      dates: [],
      authenticated: true,
      pipelineStage: 'message_persisted',
      ingestMode: 'direct',
      scoreStatus: 'prepared',
      admittedSourceKind: 'automated_source',
      admittedSourceId: randomUUID(),
      messagePersisted: false,
      createdAt: hoursAgo(1),
    });
    const result = await runBriefing(deps, { agentId, now: new Date(now) });
    expect(result).toMatchObject({ delivered: true, mailScanned: 1, highlights: 1 });
    expect(prompts[0]).toContain('Return the school form');
  });

  it('leaves old Pulse mail checks on their original cards and keeps other proposals visible', async () => {
    const pending = {
      agentId,
      status: 'pending',
      origin: 'pulse',
      proposedAction: 'Read the source',
      conversationId: null,
      snoozedUntil: null,
      acceptedTaskId: null,
      expiresAt: new Date(now + HOUR),
      createdAt: hoursAgo(8),
      updatedAt: hoursAgo(8),
    };
    for (let i = 0; i < 5; i++) {
      await put('suggestions', {
        ...pending,
        id: randomUUID(),
        sourceRef: `pulse:gmail:question-${i}`,
        summary: 'Check whether this email still needs attention?',
      });
    }
    await seedDay();
    await put('suggestions', {
      ...pending,
      id: randomUUID(),
      sourceRef: 'situation-change:plan',
      summary: 'Review changes in the trip plan',
      createdAt: hoursAgo(5),
    });
    await runJob();
    expect(prompts[0]).toContain('Review changes in the trip plan');
    expect(prompts[0]).toContain('Buy two tickets?');
    expect(prompts[0]).not.toContain('still needs attention?');
    expect(JSON.stringify(await notices())).not.toContain('still needs attention?');
    const pendingChecks = await store
      .collection('suggestions')
      .where('origin', '==', 'pulse')
      .get();
    expect(pendingChecks.size).toBe(6);
    expect(pendingChecks.docs.every((doc) => doc.get('status') === 'pending')).toBe(true);
  });

  it('says nothing on a quiet day', async () => {
    expect(await runJob()).toBe('briefing: nothing to report');
    expect(await notices()).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('never re-proposes a source an imported suggestion already answered', async () => {
    const repository = persistence.suggestions;
    if (!repository) throw new Error('missing suggestion repository');
    await put('suggestions', {
      id: randomUUID(),
      agentId,
      status: 'dismissed',
      origin: 'briefing',
      summary: 'Imported',
      proposedAction: 'Imported',
      sourceRef: 'mail-imported:0',
      conversationId: null,
      snoozedUntil: null,
      acceptedTaskId: null,
      expiresAt: new Date(now + HOUR),
      createdAt: hoursAgo(10),
      updatedAt: hoursAgo(10),
    });
    const input = {
      agentId,
      summary: 'Proposal',
      proposedAction: 'Do it',
      sourceRef: 'mail-imported:0',
      origin: 'briefing',
      expiresAt: new Date(now + HOUR),
    };
    expect(await repository.create(input)).toBeNull();
    const fresh = { ...input, sourceRef: 'mail-fresh:0' };
    const raced = await Promise.all([repository.create(fresh), repository.create(fresh)]);
    expect(raced.filter(Boolean)).toHaveLength(1);
  }, 30_000);

  it('refreshes a cancelled booking only when its authenticated source version changes', async () => {
    const at = new Date(now + 60 * 60 * 1000);
    const bookingIdentity = `cancellation-${randomUUID()}`;
    const bookingKey = emailBookingKey(agentId, bookingIdentity);
    const eventId = `calendar-event-${randomUUID()}`;
    const firstDate = new Date(at.getTime() + 5 * 24 * HOUR).toISOString().slice(0, 10);
    let eventDate = firstDate;
    const cancellationEvent = {
      summary: 'Cancelled appointment',
      description: `Booking reference ${bookingIdentity}`,
      start: eventDate,
      end: eventDate,
      calendar: 'Primary',
      calendarId: 'primary',
      allDay: true,
      eventId,
    };
    const calendarReader = async (window: { timeMin: Date; timeMax: Date }) => ({
      complete: true,
      events:
        window.timeMax.getTime() - window.timeMin.getTime() > 2 * 24 * HOUR
          ? [{ ...cancellationEvent, start: eventDate, end: eventDate }]
          : [],
    });
    const runPortable = (runAt: Date) =>
      runBriefing(
        {
          db: deps.db,
          router: deps.router,
          calendarCancellationEnabled: true,
          calendarReader,
          persistence,
        },
        { agentId, now: runAt },
      );

    await put('emailBookingOccurrences', {
      id: bookingKey,
      agentId,
      bookingKey,
      lifecycle: 'cancelled',
      dates: [
        {
          iso: firstDate,
          what: 'Cancelled appointment',
          dateRole: 'event_start',
          precision: 'date',
          civilDate: firstDate,
          lifecycle: 'cancelled',
          bookingIdentity,
        },
      ],
      sourceChannelMessageId: `gmail:${randomUUID()}`,
      sourceReceivedAt: at,
      sourceAuthenticated: true,
      version: 1,
      createdAt: at,
      updatedAt: at,
    });

    const first = await runPortable(at);
    expect(first.bookingCancellations).toBe(1);
    expect(first.suggested).toBe(1);
    const sourceDigest = (value: string) =>
      createHash('sha256').update(value).digest('hex').slice(0, 16);
    const firstSourceRef = `booking:${bookingKey}:1:cancel:${sourceDigest(bookingIdentity)}:${sourceDigest(eventId)}`;
    const firstSuggestion = await store
      .collection('suggestions')
      .where('agentId', '==', agentId)
      .where('sourceRef', '==', firstSourceRef)
      .limit(1)
      .get();
    expect(firstSuggestion.size).toBe(1);
    const firstSuggestionDoc = firstSuggestion.docs[0];
    if (!firstSuggestionDoc) throw new Error('expected first cancellation suggestion');
    await firstSuggestionDoc.ref.update({ status: 'dismissed' });

    const refreshed = await runPortable(new Date(at.getTime() + 2 * 60 * 1000));
    expect(refreshed.bookingCancellations).toBe(0);
    expect(refreshed.suggested).toBe(0);

    const secondDate = new Date(at.getTime() + 9 * 24 * HOUR).toISOString().slice(0, 10);
    eventDate = secondDate;
    await store.doc('emailBookingOccurrences', bookingKey).update({
      dates: [
        {
          iso: secondDate,
          what: 'Rescheduled cancelled appointment',
          dateRole: 'event_start',
          precision: 'date',
          civilDate: secondDate,
          lifecycle: 'cancelled',
          bookingIdentity,
        },
      ],
      version: 2,
      updatedAt: new Date(at.getTime() + 3 * 60 * 1000),
    });
    const newVersion = await runPortable(new Date(at.getTime() + 3 * 60 * 1000));
    expect(newVersion.bookingCancellations).toBe(1);
    expect(newVersion.suggested).toBe(1);
    const secondSourceRef = firstSourceRef.replace(':1:cancel:', ':2:cancel:');
    const secondSuggestion = await store
      .collection('suggestions')
      .where('agentId', '==', agentId)
      .where('sourceRef', '==', secondSourceRef)
      .limit(1)
      .get();
    expect(secondSuggestion.size).toBe(1);
  });

  async function publishScheduledProposals() {
    const at = new Date();
    const sourceDay = new Date(+at + 5 * 24 * HOUR).toISOString().slice(0, 10);
    const cancellationIdentity = 'synthetic-cancelled-booking';
    const cancelledKey = emailBookingKey(agentId, cancellationIdentity);
    const { bookingKey } = await seedBooking();
    await put('emailBookingOccurrences', {
      id: emailBookingOccurrenceId(agentId, cancelledKey),
      agentId,
      bookingKey: cancelledKey,
      lifecycle: 'cancelled',
      dates: [
        {
          iso: sourceDay,
          what: 'Cancelled synthetic booking',
          dateRole: 'event_start',
          precision: 'date',
          civilDate: sourceDay,
          lifecycle: 'cancelled',
          bookingIdentity: cancellationIdentity,
        },
      ],
      sourceChannelMessageId: 'gmail:cancelled-booking',
      sourceReceivedAt: hoursAgo(2),
      sourceAuthenticated: true,
      version: 1,
      createdAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
    });
    for (const name of ['alpha', 'beta'])
      await put('emailIngest', {
        id: randomUUID(),
        agentId,
        authenticated: true,
        channelMessageId: `gmail:payment-${name}`,
        category: 'financial',
        fromEmail: 'billing@example.test',
        subject: 'Synthetic payment',
        dates: [
          {
            iso: sourceDay,
            what: `Synthetic payment ${name}`,
            dateRole: 'payment_due',
            precision: 'date',
            civilDate: sourceDay,
          },
        ],
        createdAt: hoursAgo(2),
      });
    const scheduleId = await put('schedules', {
      id: randomUUID(),
      agentId,
      name: 'daily-briefing',
      enabled: true,
      cron: '0 8 * * *',
      taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
      nextRunAt: at,
      lastRunAt: null,
      createdAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
    });
    const repository = new FirestoreScheduleRepository(store);
    const fired = await runDueSchedules(repository, 'UTC', {
      now: at,
      isJobEnabled: (job) => job === 'briefing.compose',
    });
    const taskId = fired.find(({ schedule }) => schedule === 'daily-briefing')?.taskId;
    if (!taskId) throw new Error('The ordinary Morning Briefing did not run');
    const outcome = await executeTask(
      {
        ...deps,
        dispatcher: {
          toolDefs: () => [{ name: 'calendar.cancel_booking_event' }],
        } as unknown as ExecutorDeps['dispatcher'],
        calendarReader: async () => ({
          complete: true,
          events: [
            {
              summary: 'Cancelled synthetic booking',
              description: `Booking reference ${cancellationIdentity}`,
              start: sourceDay,
              end: sourceDay,
              calendar: 'Primary',
              calendarId: 'primary',
              allDay: true,
              eventId: 'cancelled-booking-event',
            },
          ],
        }),
      },
      taskId,
    );
    expect(outcome.outcome, outcome.detail).toBe('done');
    expect((await store.doc('tasks', taskId).get()).get('status')).toBe('done');
    const messageId = briefingMessageKey(taskId);
    const message = store.doc('messages', messageId);
    const saved = (await message.get()).data();
    if (!Array.isArray(saved?.parts)) throw new Error('Missing exact saved Morning Briefing');
    const parts = saved.parts as {
      type?: string;
      suggestionId?: string;
      data?: Record<string, unknown>;
    }[];
    const ids = parts.flatMap(({ type, suggestionId }) =>
      type === 'suggestion' && suggestionId ? [suggestionId] : [],
    );
    return {
      at,
      bookingKey,
      scheduleId,
      repository,
      taskId,
      messageId,
      message,
      saved,
      parts,
      ids,
    };
  }

  async function verifyProposalCounts(taskId: string, paymentHeld: boolean) {
    const asOf = new Date(Date.now() + 2_000);
    const activity = () => readFirestoreMorningStackActivity(store, agentId, asOf);
    const initial = await activity();
    expect(initial).toHaveLength(1);
    const counts = initial[0]?.counts;
    expect(
      counts
        ?.filter(({ kind }) => isMorningSuggestionKind(kind))
        .sort((a, b) => a.kind.localeCompare(b.kind)),
    ).toEqual([
      { kind: 'morning-booking-suggestion', produced: 1 },
      { kind: 'morning-cancellation-suggestion', produced: 1 },
      {
        kind: 'morning-payment-suggestion',
        produced: 2,
        ...(paymentHeld ? { publicationHeld: 1 } : {}),
      },
    ]);

    // A completed task cannot run twice, and publication recovery reopens its original counts.
    expect((await executeTask(deps, taskId)).outcome).toBe('not_claimable');
    const fresh = createFirestoreExecutionPersistence(store, agentId, SPACE);
    const replay = await runBriefing({ ...deps, persistence: fresh }, { agentId, taskId });
    expect(replay.outcome).toEqual({ kind: 'delivered', messageId: briefingMessageKey(taskId) });
    expect(replay.morningStackActivity).toStrictEqual(counts);
    expect(await activity()).toStrictEqual(initial);
  }

  it('holds only the payment dismissed before the scheduled Morning publication', async () => {
    const notices = persistence.ownerNotices;
    if (!notices?.postWithDecisionFence) throw new Error('Missing owner notice fence');
    const post = notices.postWithDecisionFence.bind(notices);
    let heldId: string | undefined;
    const fence = vi
      .spyOn(notices, 'postWithDecisionFence')
      .mockImplementationOnce(async (input) => {
        const source = input.requiredSuggestionSourceRefs.find((ref) =>
          ref.startsWith('gmail:payment-alpha:payment_due:'),
        );
        if (!source) throw new Error('Missing newly created payment proposal');
        heldId = suggestionIdFor(agentId, source);
        expect(input.extraParts).toContainEqual(
          expect.objectContaining({ type: 'suggestion', suggestionId: heldId }),
        );
        const decisions = new FirestoreSuggestionDecisionRepository(store, agentId);
        expect(await decisions.decide(heldId, 'dismissed')).toEqual({ ok: true });
        const stale = await post(input);
        expect(stale).toMatchObject({ status: 'stale', inactiveSuggestionSourceRefs: [source] });
        return stale;
      });
    const { taskId, ids, messageId } = await publishScheduledProposals().finally(() =>
      fence.mockRestore(),
    );
    if (!heldId) throw new Error('The real decision fence was not exercised');
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(heldId);
    const held = await store.doc('suggestions', heldId).get();
    expect(held.get('status')).toBe('dismissed');
    expect(held.get('morningPublication')).toBeUndefined();
    const asOf = new Date(Date.now() + 2_000);
    const saved = await Promise.all(ids.map((id) => store.doc('suggestions', id).get()));
    expect(saved.map((row) => row.get('morningPublication.kind')).sort()).toEqual([
      'morning-booking-suggestion',
      'morning-cancellation-suggestion',
      'morning-payment-suggestion',
    ]);
    for (const row of saved) expect(row.get('morningPublication.messageId')).toBe(messageId);
    const feedback = async () =>
      (await firestoreBriefingPublicationEvidence(store, true)(agentId, asOf))
        .morningSuggestionFeedback;
    const observed = await feedback();
    expect(observed).toEqual(
      [
        'morning-booking-suggestion',
        'morning-cancellation-suggestion',
        'morning-payment-suggestion',
      ].map((kind) => ({
        kind,
        saved: 1,
        dismissed: 0,
        unknown: 0,
        useful: 0,
        notUseful: 0,
        voteUnknown: 0,
      })),
    );
    await verifyProposalCounts(taskId, true);
    expect(await feedback()).toEqual(observed);
    expect((await store.collection('messages').where('taskId', '==', taskId).get()).size).toBe(1);
  }, 40_000);

  it('reports exact ordinary booking, payment and cancellation suggestions from one scheduled briefing', async () => {
    const {
      at,
      bookingKey,
      scheduleId,
      repository,
      taskId,
      messageId,
      message,
      saved,
      parts,
      ids,
    } = await publishScheduledProposals();
    await verifyProposalCounts(taskId, false);
    expect(ids).toHaveLength(4);
    const references = await Promise.all(ids.map((id) => store.doc('suggestions', id).get()));
    const kinds = [
      'morning-booking-suggestion',
      'morning-cancellation-suggestion',
      'morning-payment-suggestion',
      'morning-payment-suggestion',
    ];
    const byLabel = [
      { label: 'Booking suggestions', delivered: 1, recordOnly: 0 },
      { label: 'Booking cancellation suggestions', delivered: 1, recordOnly: 0 },
      { label: 'Payment reminder suggestions', delivered: 2, recordOnly: 0 },
    ];
    expect(references.map((reference) => reference.get('morningPublication.kind')).sort()).toEqual(
      kinds,
    );
    for (const reference of references)
      expect(reference.get('morningPublication')).toEqual({
        kind: expect.any(String),
        version: 1,
        messageId,
      });

    const asOf = new Date(Date.now() + 2_000);
    const read = async () => {
      const publications = await firestoreBriefingCostPublications(store)(agentId, asOf);
      return {
        deliveries: (
          await savedPulseDeliveriesView(
            async () => savedScheduledPublicationClaims(publications),
            agentId,
            asOf,
          )
        )?.byKind,
        costs: proactivePublishingCostsView([], publications).byKind,
      };
    };
    const activity = firestoreBriefingPublicationEvidence(store, true);
    const feedback = async () => (await activity(agentId, asOf)).morningSuggestionFeedback;
    const noVotes = { useful: 0, notUseful: 0, voteUnknown: 0 };
    const booking = {
      kind: 'morning-booking-suggestion',
      saved: 1,
      dismissed: 0,
      unknown: 0,
      ...noVotes,
    };
    const cancellation = {
      kind: 'morning-cancellation-suggestion',
      saved: 1,
      dismissed: 0,
      unknown: 0,
      ...noVotes,
    };
    const payments = {
      kind: 'morning-payment-suggestion',
      saved: 2,
      dismissed: 0,
      unknown: 0,
      ...noVotes,
    };
    expect(await feedback()).toEqual([booking, cancellation, payments]);
    expect(
      (await firestoreBriefingPublicationEvidence(store)(agentId, asOf)).morningSuggestionFeedback,
    ).toBeNull();
    const report = await read();
    for (const { label, delivered } of byLabel) {
      expect(report.deliveries).toContainEqual({ label, delivered, recordOnly: 0 });
      expect(report.costs).toContainEqual({
        label,
        saved: delivered,
        shared: delivered,
        unknown: 0,
      });
    }
    const payment = references.find((ref) => ref.get('morningPublication.kind') === kinds[2]);
    if (!payment) throw new Error('Missing exact payment suggestion');
    const paymentRow = payment.data();
    const paymentId = paymentRow?.id;
    const paymentPart = parts.find((part) => part.suggestionId === paymentId);
    if (typeof paymentId !== 'string' || !paymentRow || !paymentPart)
      throw new Error('Missing attached payment part');
    const ratings = new FirestoreMorningSuggestionRatingRepository(store, agentId);
    const target = { conversationId: saved.conversationId, messageId };
    const useful = { suggestionId: paymentId, verdict: 'useful' } as const;
    const initial = ids.map((suggestionId) => ({ suggestionId, verdict: null }));
    const unrated = await ratings.read(target);
    expect(unrated).toHaveLength(initial.length);
    expect(unrated).toEqual(expect.arrayContaining(initial));
    const otherOwner = new FirestoreMorningSuggestionRatingRepository(store, randomUUID());
    expect(await otherOwner.read(target)).toEqual([]);
    expect(await otherOwner.rate({ ...target, ...useful })).toBeNull();
    expect(await ratings.rate({ ...target, ...useful, suggestionId: randomUUID() })).toBeNull();
    const copyId = briefingMessageKey(randomUUID());
    const copy = store.doc('messages', copyId);
    await copy.create({ ...saved, id: copyId, channelMessageId: copyId });
    try {
      const copied = { ...target, messageId: copyId };
      expect(await ratings.read(copied)).toEqual([]);
      expect(await ratings.rate({ ...copied, ...useful })).toBeNull();
      expect(await ratings.read(target)).toEqual([]);
      expect(await ratings.rate({ ...target, ...useful })).toBeNull();
      expect(await feedback()).toEqual([]);
    } finally {
      await copy.delete();
    }
    const expectOnePayment = async () => {
      expect(await feedback()).toEqual([booking, cancellation, { ...payments, saved: 1 }]);
      expect((await read()).deliveries).toContainEqual({
        label: 'Payment reminder suggestions',
        delivered: 1,
        recordOnly: 0,
      });
    };
    for (const mutation of [
      { agentId: randomUUID() },
      { status: 'superseded' },
      { morningPublication: { ...paymentRow.morningPublication, messageId: 'another-message' } },
    ]) {
      await payment.ref.update(mutation);
      try {
        await expectOnePayment();
      } finally {
        await payment.ref.set(paymentRow);
      }
    }
    const { morningPublication: _, ...legacy } = paymentRow;
    await payment.ref.set(legacy);
    await expectOnePayment();
    await payment.ref.set(paymentRow);
    await message.update({ parts: [...parts, paymentPart] });
    await expectOnePayment();
    expect(await ratings.rate({ ...target, ...useful })).toBeNull();
    await message.update({ parts, hiddenAt: at });
    expect(await ratings.read(target)).toEqual([]);
    expect(await ratings.rate({ ...target, ...useful })).toBeNull();
    expect((await read()).deliveries).toEqual([]);
    expect(await feedback()).toEqual([]);

    // The ordinary list is the evidence. It doesn't need the ranked Stack envelope.
    const withoutStack = parts.map((part) => {
      if (part.data?.kind !== 'briefing') return part;
      const { morningStackCount: _, morningStackActivity: __, ...data } = part.data;
      return { ...part, data };
    });
    await message.update({ parts: withoutStack, hiddenAt: null });
    const decisions = new FirestoreSuggestionDecisionRepository(store, agentId);
    const publishedAt = decodeRecord<Date>(saved.createdAt);
    const decidedAt = new Date(+publishedAt + 1);
    expect(await decisions.decide(paymentId, 'dismissed', decidedAt)).toEqual({ ok: true });
    const dismissed = { ...payments, dismissed: 1 };
    expect(await feedback()).toEqual([booking, cancellation, dismissed]);
    expect(await decisions.decide(paymentId, 'dismissed', asOf)).toEqual({ ok: true });
    const siblingId = references
      .find((ref) => ref !== payment && ref.get('morningPublication.kind') === payments.kind)
      ?.get('id');
    if (typeof siblingId !== 'string') throw new Error('Missing sibling payment suggestion');
    expect(await decisions.decide(siblingId, 'snoozed', decidedAt)).toMatchObject({ ok: true });
    expect(await ratings.read(target)).toEqual(unrated);
    expect(await feedback()).toEqual([booking, cancellation, dismissed]);
    expect(await read()).toEqual(report);

    // With no primary chat at publication, the notice stays in Notifications.
    // Accepting its proposal creates the follow-up in the new primary chat.
    const notifications = await store.doc('notificationConversations', agentId).get();
    expect(notifications.get('conversationId')).toBe(saved.conversationId);
    const acceptedAt = new Date(+decidedAt + 1);
    const accepted = await decisions.decide(siblingId, 'accepted', acceptedAt);
    if (!accepted.ok || !accepted.taskId) throw new Error('Missing accepted payment task');
    expect(await decisions.decide(siblingId, 'accepted', acceptedAt)).toEqual(accepted);
    const primary = await store.doc('primaryConversations', agentId).get();
    const primaryId = primary.get('conversationId');
    expect(primaryId).toEqual(expect.any(String));
    expect(primaryId).not.toBe(saved.conversationId);
    expect(await persistence.tasks.getTask(accepted.taskId)).toMatchObject({
      agentId,
      conversationId: primaryId,
      trigger: { payload: { suggestionId: siblingId } },
    });
    expect(await feedback()).toEqual([booking, cancellation, dismissed]);
    expect(await read()).toEqual(report);

    // Routing across conversations must not let an accepted row borrow the other payment's source.
    const wrongChat = { conversationId: primaryId, messageId };
    const acceptedVote = { suggestionId: siblingId, verdict: 'not_useful' } as const;
    expect(await ratings.read(wrongChat)).toEqual([]);
    expect(await ratings.rate({ ...wrongChat, ...acceptedVote })).toBeNull();
    expect(await ratings.read(target)).toEqual(unrated);
    const sibling = store.doc('suggestions', siblingId);
    const acceptedRow = (await sibling.get()).data();
    if (!acceptedRow) throw new Error('Missing accepted payment suggestion');
    for (const change of [
      { sourceRef: paymentRow.sourceRef },
      { acceptedTaskId: randomUUID() },
      { acceptedTaskId: saved.taskId },
      { conversationId: randomUUID() },
      { status: 'pending' },
    ]) {
      await sibling.update(change);
      try {
        expect(await ratings.rate({ ...target, ...acceptedVote })).toBeNull();
        expect(await feedback()).toEqual([booking, cancellation, { ...dismissed, saved: 1 }]);
        expect((await read()).deliveries).toContainEqual({
          label: 'Payment reminder suggestions',
          delivered: 1,
          recordOnly: 0,
        });
      } finally {
        await sibling.set(acceptedRow);
      }
    }

    // A real dismissal cannot be attributed to a different publication or its sibling.
    const decided = (await payment.ref.get()).data();
    if (!decided) throw new Error('Missing saved payment decision');
    await payment.ref.update({ 'morningPublication.messageId': 'another-message' });
    await expectOnePayment();
    expect(await ratings.rate({ ...target, ...useful })).toBeNull();
    await payment.ref.set(decided);

    // Invalid decision evidence leaves the delivery intact, with feedback unknown.
    for (const mutation of [
      { updatedAt: new Date(+publishedAt - 1) },
      { updatedAt: asOf },
      { updatedAt: new Date(+asOf + 1) },
      { expiresAt: decidedAt },
      { updatedAt: null },
      { acceptedTaskId: randomUUID() },
    ]) {
      await payment.ref.update(mutation);
      try {
        expect(await feedback()).toEqual([booking, cancellation, { ...payments, unknown: 1 }]);
        expect(await read()).toEqual(report);
      } finally {
        await payment.ref.set(decided);
      }
    }
    await payment.ref.update({ updatedAt: publishedAt });
    expect(await feedback()).toEqual([booking, cancellation, dismissed]);
    await payment.ref.set(decided);

    // A dismissed suggestion can be useful, and an accepted suggestion can be unhelpful.
    const bookingId = references
      .find((ref) => ref.get('morningPublication.kind') === booking.kind)
      ?.get('id');
    const cancellationId = references
      .find((ref) => ref.get('morningPublication.kind') === cancellation.kind)
      ?.get('id');
    if (typeof bookingId !== 'string' || typeof cancellationId !== 'string')
      throw new Error('Missing saved booking or cancellation suggestion');
    const bookingVote = { suggestionId: bookingId, verdict: 'useful' } as const;
    const cancellationVote = { suggestionId: cancellationId, verdict: 'not_useful' } as const;
    const firstVote = { ...useful, verdict: 'not_useful' } as const;
    const ratingsDoc = store.doc('pulseCardRatings', messageId);
    const originalCards = (await ratingsDoc.get()).data()?.cards;
    const ratedAt = new Date(+acceptedAt + 1);
    const clock = vi.spyOn(store, 'now').mockReturnValue(ratedAt);
    try {
      expect(await ratings.rate({ ...target, ...firstVote })).toEqual(firstVote);
      const first = await ratingsDoc.get();
      clock.mockReturnValue(new Date(+ratedAt + 1));
      expect(await ratings.rate({ ...target, ...firstVote })).toEqual(firstVote);
      expect((await ratingsDoc.get()).data()).toEqual(first.data());
      expect(await feedback()).toEqual([booking, cancellation, { ...dismissed, notUseful: 1 }]);
      for (const vote of [acceptedVote, bookingVote, cancellationVote, useful])
        expect(await ratings.rate({ ...target, ...vote })).toEqual(vote);
    } finally {
      clock.mockRestore();
    }
    const reopened = new FirestoreMorningSuggestionRatingRepository(store, agentId);
    const votes = await reopened.read(target);
    expect(votes).toHaveLength(4);
    expect(votes).toEqual(
      expect.arrayContaining([useful, acceptedVote, bookingVote, cancellationVote]),
    );
    const ratedBooking = { ...booking, useful: 1 };
    const ratedCancellation = { ...cancellation, notUseful: 1 };
    const ratedPayments = { ...dismissed, useful: 1, notUseful: 1 };
    const rated = [ratedBooking, ratedCancellation, ratedPayments];
    expect(await feedback()).toEqual(rated);
    expect(await read()).toEqual(report);
    expect((await payment.ref.get()).data()).toEqual(decided);
    expect((await sibling.get()).data()).toEqual(acceptedRow);
    expect(await decisions.decide(siblingId, 'accepted', acceptedAt)).toEqual(accepted);

    // A malformed vote cannot overwrite or invalidate its sibling or change delivery counts.
    const original = (await ratingsDoc.get()).data();
    if (!original?.morningSuggestionVotes?.[paymentId])
      throw new Error('Missing saved payment vote');
    expect(original.cards).toEqual(originalCards ?? []);
    expect(Object.keys(original.morningSuggestionVotes).sort()).toEqual([...ids].sort());
    for (const change of [
      { suggestionId: siblingId },
      { conversationId: primaryId },
      { messageId: copyId },
      { kind: booking.kind },
      { verdict: 'accepted' },
      { ratedAt: new Date(+publishedAt - 1) },
    ]) {
      await ratingsDoc.update({
        [`morningSuggestionVotes.${paymentId}`]: {
          ...original.morningSuggestionVotes[paymentId],
          ...change,
        },
      });
      try {
        expect(await feedback()).toEqual([
          ratedBooking,
          ratedCancellation,
          { ...dismissed, notUseful: 1, voteUnknown: 1 },
        ]);
        expect(await reopened.read(target)).toEqual(
          votes.filter((row) => row.suggestionId !== paymentId),
        );
        expect(await reopened.rate({ ...target, ...firstVote })).toBeNull();
      } finally {
        await ratingsDoc.set(original);
      }
    }
    await ratingsDoc.update({ messageId: copyId });
    try {
      expect(await reopened.read(target)).toEqual([]);
      expect(await reopened.rate({ ...target, ...firstVote })).toBeNull();
      expect(await feedback()).toEqual([
        { ...booking, voteUnknown: 1 },
        { ...cancellation, voteUnknown: 1 },
        { ...dismissed, voteUnknown: 2 },
      ]);
      expect(await read()).toEqual(report);
    } finally {
      await ratingsDoc.set(original);
    }
    const erasure = store.doc('privacyErasureJobs', agentId);
    await erasure.set({ agentId, status: 'active' });
    try {
      expect(await reopened.read(target)).toEqual([]);
      expect(await reopened.rate({ ...target, ...firstVote })).toBeNull();
    } finally {
      await erasure.delete();
    }
    expect(await reopened.read(target)).toEqual(votes);
    expect(await feedback()).toEqual(rated);
    const suggestions = persistence.suggestions;
    if (!suggestions) throw new Error('Missing Firestore suggestion repository');
    expect(await suggestions.supersedeBooking(agentId, bookingKey, asOf)).toBe(1);
    expect(await feedback()).toEqual([ratedCancellation, ratedPayments]);
    expect(await reopened.rate({ ...target, ...bookingVote, verdict: 'not_useful' })).toBeNull();
    expect(await reopened.read(target)).toEqual(
      votes.filter((row) => row.suggestionId !== bookingId),
    );
    expect((await read()).deliveries).toEqual(
      report.deliveries?.filter(({ label }) => label !== 'Booking suggestions'),
    );
    expect(await runDueSchedules(repository, 'UTC', { now: at })).toEqual([]);
    expect((await store.doc('schedules', scheduleId).get()).get('lastRunAt')).toBeDefined();
  }, 40_000);
});
