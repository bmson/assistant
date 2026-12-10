import { briefingMessageKey, savedBriefingMatches, scheduledBriefingIdentity } from './briefing.js';
import type { CostEvidence } from './cost-evidence.js';
import { shipmentNoticeKeys } from './pulse-deliveries.js';
import type { Records } from './records.js';

export const briefingCostReadLimit = 100;
export const briefingCostMessageReadLimit = 2_000;
export const briefingModelNotDispatched = 'briefing-model-not-dispatched-v1';

export interface BriefingCostPublication {
  messageId: string;
  taskId: string;
  cardKeys: string[];
  noModelDispatch: boolean;
  canonicalPublication: boolean;
  taskDone: boolean;
  events: { id: string; reservationId: string | null; usd: string; evidence: CostEvidence }[];
  attempts: { id: string; status: string; attemptStartedAt: Date | null }[];
}

export type ReadBriefingCostPublications = (
  agentId: string,
  asOf: Date,
) => Promise<BriefingCostPublication[]>;

type BriefingTask = Pick<
  Records['tasks'],
  'id' | 'agentId' | 'trigger' | 'createdAt' | 'type' | 'status'
>;
type BriefingMessage = Pick<
  Records['messages'],
  'id' | 'role' | 'origin' | 'parts' | 'taskId' | 'hiddenAt' | 'channelMessageId'
>;

/** The repositories supply the owned message and its task from one read snapshot. */
export function briefingCostPublication(
  message: BriefingMessage,
  task: BriefingTask,
  agentId: string,
): Omit<BriefingCostPublication, 'events' | 'attempts'> | null {
  if (
    message.hiddenAt ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    !scheduledBriefingIdentity(task) ||
    !savedBriefingMatches(message, task.id)
  )
    return null;

  const parts = message.parts as {
    type?: string;
    data?: { kind?: string; id?: string; modelDispatch?: string };
  }[];
  const briefing = parts.find(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      part.data.id === `briefing-${task.id}`,
  );
  return {
    messageId: message.id,
    taskId: task.id,
    cardKeys: [
      ...new Set([
        ...shipmentNoticeKeys(parts),
        ...parts.flatMap((part) =>
          part?.type === 'data-card' &&
          part.data?.kind === 'proactive-alert' &&
          typeof part.data.id === 'string' &&
          part.data.id.startsWith('bill-due:')
            ? [part.data.id]
            : [],
        ),
      ]),
    ],
    canonicalPublication:
      message.id === briefingMessageKey(task.id) ||
      message.channelMessageId === briefingMessageKey(task.id),
    noModelDispatch: briefing?.data?.modelDispatch === briefingModelNotDispatched,
    taskDone: task.status === 'done',
  };
}
