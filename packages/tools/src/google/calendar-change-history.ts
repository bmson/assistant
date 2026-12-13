import {
  CALENDAR_CHANGE_HISTORY_TOOL,
  type CalendarDigestRepository,
  calendarChangeHistory,
  isCalendarChangeHistoryRequest,
} from '@assistant/persistence';
import { z } from 'zod';
import { register } from '../register.js';
import type { ToolRegistry } from '../registry.js';

export function registerCalendarChangeHistoryTool(
  registry: ToolRegistry,
  readDigest: CalendarDigestRepository['readCalendarDigest'],
) {
  register(
    registry,
    {
      name: CALENDAR_CHANGE_HISTORY_TOOL,
      description: 'Read recent changes observed on the owner’s selected Google calendars.',
      inputSchema: z.strictObject({}),
      risk: 'autonomous',
      acceptsUntrustedInput: false,
      execute: async (_input, ctx) => {
        if (ctx.trust !== 'owner' || !isCalendarChangeHistoryRequest(ctx.directOwnerChatText ?? ''))
          throw new Error('An explicit current owner chat request is required');
        return calendarChangeHistory(await readDigest(ctx.agentId), ctx.now());
      },
    },
    { ownerOnly: true, confidentialRead: true, returnsUntrustedContent: true },
  );
}
