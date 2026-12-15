import { randomUUID } from 'node:crypto';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import { createPostgresMemoryToolRepository, type Db, memories, tasks } from '@assistant/db';
import type { Records } from '@assistant/persistence';
import {
  type EmbeddingSpace,
  type ExecutionPersistence,
  type InvitationResponseReadback,
  newTaskRecord,
} from '@assistant/persistence';
import { registerPortableMemoryTools } from '@assistant/tools/builtin';
import { ToolDispatcher } from '@assistant/tools/dispatcher';
import { GoogleClient, registerAccountAwareCalendarTools } from '@assistant/tools/modules/google';
import { ToolRegistry } from '@assistant/tools/registry';
import { and, eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { decodeRecord, type InstallationStore } from '../../../packages/firestore/src/store.js';

// Separate owner turn. The read neither supplies a time zone/end nor requests a write.
export async function exerciseApprovedInvitation({
  event,
  agentId,
  db,
  store,
  persistence,
  ownerRequest,
}: {
  event: NonNullable<InvitationResponseReadback['acceptedEvent']>;
  agentId: string;
  db: Db;
  store?: InstallationStore;
  persistence: ExecutionPersistence;
  ownerRequest?: {
    text: string;
    start: string;
    end: string;
    logistics: string;
    space: EmbeddingSpace;
  };
}) {
  const text =
    ownerRequest?.text ??
    'Add the garden day at Orchard Gardens to my personal primary Calendar on December 12, 2026, from 2:30 to 4 PM Pacific. No guests.';
  const task = {
    ...newTaskRecord(
      { agentId, type: 'adhoc', trust: 'owner', trigger: { text } },
      randomUUID(),
      new Date(),
    ),
    status: 'running',
  };
  if (store) await store.doc('tasks', task.id).set(task);
  else await db.insert(tasks).values(task);
  const ctx = {
    db,
    agentId,
    taskId: task.id,
    trust: 'owner' as const,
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
  let eventReads = 0;
  let saved: Record<string, unknown> | undefined;
  Object.defineProperty(client, 'api', {
    value: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/calendarList/primary'))
        return { id: calendarId, summary: 'Personal', accessRole: 'owner' };
      if (!url.includes(`/calendars/${encodeURIComponent(calendarId)}/events`))
        throw Error('Unexpected calendar');
      if (init?.method === 'POST') {
        writes++;
        saved = {
          ...JSON.parse(String(init.body)),
          status: 'confirmed',
          htmlLink: 'https://calendar.google.com/calendar/event?eid=fake',
        };
      } else {
        if (!saved || !url.endsWith(`/${saved.id}`)) throw Error('Unknown event');
        eventReads++;
      }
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
    if (ownerRequest) {
      registerPortableMemoryTools(registry, {
        memory: store
          ? persistence.memory
          : createPostgresMemoryToolRepository(db, ownerRequest.space),
        embed: async (texts) =>
          texts.map(() => [1, ...Array<number>(ownerRequest.space.dimensions - 1).fill(0)]),
      });
    }
    return new ToolDispatcher(
      db,
      registry,
      persistence.toolExecution,
      persistence.costs,
      persistence.approvals,
      persistence.approvalPolicies,
    );
  };
  const start = ownerRequest?.start ?? `${event.eventDate}T14:30:00-08:00`;
  const end = ownerRequest?.end ?? `${event.eventDate}T16:00:00-08:00`;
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
      start,
      end,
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
    location: event.timeAndPlace?.place,
    attendees: [],
    start: { dateTime: start },
    end: { dateTime: end },
  });
  expect(saved).not.toHaveProperty('description');
  expect(writes).toBe(1);
  expect(eventReads).toBeGreaterThanOrEqual(1);
  let logisticsRows = 0;
  if (ownerRequest) {
    expect(
      await makeDispatcher().dispatch({
        task,
        ctx,
        step: 2,
        toolName: 'memory.save',
        args: {
          content: ownerRequest.logistics,
          category: 'knowledge',
          kind: 'fact',
          domain: 'home',
        },
        provenance: { plannerVersion: 1, promptVersion: 1, model: 'synthetic/test' },
        modelToolCallId: randomUUID(),
      }),
    ).toMatchObject({ kind: 'executed', result: { saved: true, quarantined: false } });
    const rows = store
      ? (await store.collection('memories').where('sourceTaskId', '==', task.id).get()).docs.map(
          (doc) => decodeRecord<Records['memories']>(doc.data()),
        )
      : await db
          .select()
          .from(memories)
          .where(and(eq(memories.agentId, agentId), eq(memories.sourceTaskId, task.id)));
    expect(rows).toMatchObject([
      {
        agentId,
        sourceTaskId: task.id,
        originTrust: 'owner',
        quarantined: false,
        content: ownerRequest.logistics,
      },
    ]);
    logisticsRows = rows.length;
  }
  return {
    approvalBeforeWrite: true,
    calendarWrites: writes,
    calendarReadbacks: eventReads,
    approvedExecutions: 2,
    attendees: 0,
    logisticsRows,
    start,
    end,
  };
}
