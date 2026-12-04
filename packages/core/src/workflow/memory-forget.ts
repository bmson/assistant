import { explicitlyDisallowsTools } from './conversation-local-context.js';
import type { ActionEvidence } from './response-contract.js';

const lead = String.raw`(?:(?:please\s+|(?:can|could|would)\s+you\s+)(?:please\s+)?)?forget\s+(?:(?:my|the)\s+)?saved\s+(?:memory|note|fact)\b`;
const requestPattern = new RegExp(`^${lead}`, 'iu');
const exactPattern = new RegExp(
  String.raw`^${lead}\s+(?:about|containing)\s+(?:"([^"\r\n]{3,160})"|“([^”\r\n]{3,160})”)[.!?]?$`,
  'iu',
);

export function isMemoryForgetRequest(text: string): boolean {
  const request = text.trim();
  return requestPattern.test(request) && !explicitlyDisallowsTools(request);
}

export function parseMemoryForget(text: string): string | undefined {
  if (!isMemoryForgetRequest(text)) return undefined;
  const match = exactPattern.exec(text.trim());
  const selector = (match?.[1] ?? match?.[2])?.trim();
  return selector && selector.length >= 3 ? selector : undefined;
}

export function memoryForgetReply(
  text: string,
  evidence: ActionEvidence[],
): { text: string; confirmed: boolean } | undefined {
  if (!isMemoryForgetRequest(text)) return undefined;
  if (!parseMemoryForget(text))
    return {
      text: 'Which saved memory should I forget? Give me a distinctive phrase from it in quotation marks.',
      confirmed: false,
    };
  if (
    evidence.some(
      (row) =>
        row.fromCurrentTask !== false &&
        row.toolName === 'memory.forget' &&
        row.status === 'denied',
    )
  )
    return { text: 'I kept the saved note.', confirmed: false };
  const receipt = evidence.findLast(
    (row) =>
      row.fromCurrentTask !== false &&
      row.toolName === 'memory.forget' &&
      row.status === 'succeeded',
  );
  const result = receipt?.result as
    | {
        ok?: boolean;
        operationId?: string;
        outcome?: string;
        memoryId?: string;
      }
    | undefined;
  if (
    result?.ok === true &&
    result.outcome === 'forgotten' &&
    result.operationId &&
    result.memoryId
  )
    return {
      text: 'I removed that item from saved Memory. Your past chats are still available in history.',
      confirmed: true,
    };
  const reason =
    result?.outcome === 'ambiguous_memory'
      ? 'More than one saved memory contains that phrase. Give me a more specific phrase from the item you want me to forget.'
      : result?.outcome === 'memory_not_found'
        ? 'I couldn’t find an active saved memory containing that phrase. What exact phrase is in the saved item?'
        : result?.outcome === 'stale_target'
          ? 'That saved memory changed before I could remove it. Please check the current saved item.'
          : 'I couldn’t confirm the removal. Please check the item in saved Memory.';
  return { text: reason, confirmed: false };
}
