import { randomUUID } from 'node:crypto';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import { type Db, tasks } from '@assistant/db';
import type {
  ExecutionPersistence,
  InvitationResponseReadback,
  Records,
} from '@assistant/persistence';
import { ToolDispatcher } from '@assistant/tools/dispatcher';
import { GoogleClient, registerAccountAwareCalendarTools } from '@assistant/tools/modules/google';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';

// Separate owner turn. The read neither supplies a time zone/end nor requests a write.
export async function exerciseApprovedInvitation({
  event,
  agentId,
  db,
  store,
  persistence,
}: {
  event: NonNullable<InvitationResponseReadback['acceptedEvent']>;
  agentId: string;
  db: Db;
  store?: InstallationStore;
  persistence: ExecutionPersistence;
}) {
  const text =
    'Add the garden day at Orchard Gardens to my personal primary Calendar on December 12, 2026, from 2:30 to 4 PM Pacific. No guests.';
  const input = {
    agentId,
    type: 'adhoc' as const,
    trust: 'owner' as const,
    status: 'running' as const,
  };
  const task = store
    ? ({
        ...input,
        id: randomUUID(),
        createdAt: new Date(),
        updatedAt: new Date(),
        queueGeneration: 0,
        stepCount: 0,
      } as Records['tasks'])
    : (await db.insert(tasks).values(input).returning())[0];
  if (!task) throw new Error('Missing owner task');
  if (store) await store.doc('tasks', task.id).set(task);
  const ctx = {
    db,
    agentId,
    taskId: task.id,
    trust: input.trust,
    tainted: false,
    ownerIntent: extractOwnerIntent({ trust: 'owner', text }),
    directOwnerChatText: text,
    now: () => new Date(),
    signal: new AbortController().signal,
    log: async () => {},
  };
  const client = new GoogleClient({
    clientId: 'test',
    clientSecret: 'synthetic',
    refreshToken: 'inert',
  });
  const calendarId = 'primary@example.test';
  let writes = 0;
  let saved: Record<string, unknown> | undefined;
  Object.defineProperty(client, 'api', {
    value: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/calendarList/primary'))
        return { id: calendarId, summary: 'Personal', accessRole: 'owner' };
      if (!url.includes('/calendars/' + encodeURIComponent(calendarId) + '/events'))
        throw Error('Unexpected calendar');
      if (init?.method === 'POST') {
        writes++;
        saved = {
          ...JSON.parse(String(init.body)),
          status: 'confirmed',
          htmlLink: 'https://calendar.google.com/calendar/event?eid=fake',
        };
      } else if (!saved || !url.endsWith('/' + saved.id)) throw Error('Unknown event');
      return structuredClone(saved);
    },
  });
  const connectionId = randomUUID();
  const makeDispatcher = () => {
    const registry = new ToolRegistry();
    registerAccountAwareCalendarTools(registry, {
      client: new GoogleClient({
        clientId: 'assistant',
        clientSecret: 'synthetic',
        refreshToken: 'inert',
      }),
      botEmail: 'assistant@example.test',
      ownerEmail: calendarId,
      creationExecution: persistence.toolExecution,
      personalAccount: async () => ({
        client,
        connectionId,
        subject: 'synthetic',
        email: calendarId,
        calendarWrite: true,
      }),
    });
    return new ToolDispatcher(
      db,
      registry,
      persistence.toolExecution,
      persistence.costs,
      persistence.approvals,
      persistence.approvalPolicies,
    );
  };
  const pending = await makeDispatcher().dispatch({
    task,
    step: 1,
    toolName: 'calendar.create_event',
    ctx,
    args: {
      account: 'personal',
      calendarId: 'primary',
      summary: event.title,
      location: event.timeAndPlace?.place,
      start: event.eventDate + 'T14:30:00-08:00',
      end: event.eventDate + 'T16:00:00-08:00',
      attendees: [],
    },
    provenance: { plannerVersion: 1, promptVersion: 1, model: 'synthetic/test' },
    modelToolCallId: randomUUID(),
  });
  expect(pending).toMatchObject({ kind: 'awaiting_approval' });
  if (pending.kind !== 'awaiting_approval') throw Error('Missing approval');
  expect(writes).toBe(0);
  expect(
    await persistence.approvals.resolve({
      approvalId: pending.approvalId,
      decision: 'approved',
      via: 'web',
      expectedAgentId: agentId,
      deferNotification: true,
    }),
  ).toMatchObject({ ok: true });
  if (store) await store.doc('tasks', task.id).update({ status: 'running' });
  else await db.update(tasks).set({ status: 'running' }).where(eq(tasks.id, task.id));
  for (const dispatcher of [makeDispatcher(), makeDispatcher()]) {
    expect(await dispatcher.executeApproved(pending.toolCallId, ctx)).toMatchObject({
      kind: 'executed',
      result: {
        effectStatus: 'completed',
        sameOperationReadback: true,
        calendarId,
        summary: event.title,
        invited: [],
      },
    });
  }
  expect(saved).toMatchObject({
    summary: event.title,
    location: 'Orchard Gardens',
    attendees: [],
    start: { dateTime: '2026-12-12T14:30:00-08:00' },
  });
  expect(saved).not.toHaveProperty('description');
  expect(writes).toBe(1);
}
