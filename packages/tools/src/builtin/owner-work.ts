import {
  type OwnerWorkKind,
  type OwnerWorkRecord,
  ownerWorkTool,
  parseOwnerWorkRequest,
} from '@assistant/persistence';
import { z } from 'zod';
import { register } from '../register.js';
import type { ToolRegistry } from '../registry.js';

export interface OwnerWorkTools {
  list(agentId: string, kind: OwnerWorkKind): Promise<OwnerWorkRecord[]>;
  cancel(
    agentId: string,
    kind: OwnerWorkKind,
    target: OwnerWorkRecord,
    requestTaskId: string,
  ): Promise<
    { target: OwnerWorkRecord; transitioned: boolean } | 'use_another_chat' | 'protected' | null
  >;
}

export const OWNER_WORK_LOOKUP_LIMIT = 100;
const normalize = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function registerOwnerWorkTools(registry: ToolRegistry, deps: OwnerWorkTools) {
  for (const name of ['tasks.work_status', 'tasks.cancel_work'] as const) {
    const cancel = name === 'tasks.cancel_work';
    register(
      registry,
      {
        name,
        description: cancel
          ? 'Cancel the exact goal or mission named in the current owner chat. Keeps the saved record.'
          : 'Read the exact goal or mission named in the current owner chat.',
        inputSchema: z.object({}).strict(),
        risk: 'autonomous',
        acceptsUntrustedInput: false,
        execute: async (_args, ctx) => {
          const request = parseOwnerWorkRequest(ctx.directOwnerChatText ?? '');
          if (ctx.trust !== 'owner' || ctx.tainted || !request || ownerWorkTool(request) !== name)
            throw new Error('An explicit current owner chat request is required');
          const { kind } = request;
          const rows = await deps.list(ctx.agentId, kind);
          if (rows.length > OWNER_WORK_LOOKUP_LIMIT) return { kind, outcome: 'lookup_limit' };
          const query = normalize(request.name);
          const exact = rows.filter((row) => normalize(row.name) === query || row.id === query);
          if (exact.length !== 1) {
            const matches = exact.length
              ? exact
              : rows.filter((row) => normalize(row.name).includes(query));
            return matches.length
              ? { kind, outcome: 'choose', matches: matches.slice(0, 5) }
              : { kind, outcome: 'not_found' };
          }
          const target = exact[0];
          if (!target) return { kind, outcome: 'not_found' };
          if (!cancel) return { kind, outcome: 'status', target };
          const current = await deps.cancel(ctx.agentId, kind, target, ctx.taskId);
          if (typeof current === 'string') return { kind, outcome: current };
          if (!current || current.target.id !== target.id) return { kind, outcome: 'unconfirmed' };
          const stopped = kind === 'goal' ? 'abandoned' : 'cancelled';
          return {
            kind,
            outcome:
              current.target.status === stopped
                ? current.transitioned
                  ? 'cancelled'
                  : 'already_cancelled'
                : 'terminal',
            target: current.target,
          };
        },
      },
      cancel ? { privateWrite: true } : { confidentialRead: true },
    );
  }
}
