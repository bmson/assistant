import { ownerWorkTool, parseOwnerWorkRequest } from '@assistant/persistence';
import type { ActionEvidence } from './response-contract.js';

function label(value: unknown) {
  return typeof value === 'string'
    ? value
        .slice(0, 200)
        .replace(/[\r\n]+/g, ' ')
        .replace(/[`*_[\]<>]/g, '\\$&')
    : '';
}

export function ownerWorkReply(text: string, evidence: readonly ActionEvidence[]) {
  const request = parseOwnerWorkRequest(text);
  if (!request) return;
  const { action, kind } = request;
  const receipt = evidence.findLast(
    (row) =>
      row.fromCurrentTask !== false &&
      row.status === 'succeeded' &&
      row.toolName === ownerWorkTool(request),
  )?.result as
    | {
        kind?: string;
        outcome?: string;
        target?: { id?: string; name?: string; status?: string };
        matches?: { id: string; name: string; status: string }[];
      }
    | undefined;
  if (receipt?.kind === kind) {
    const { outcome, target, matches } = receipt;
    const named = `the “${label(target?.name)}” ${kind}`;
    if (target?.id && target.name && target.status) {
      const status =
        target.status === 'abandoned' ? 'cancelled' : target.status.replaceAll('_', ' ');
      if (outcome === 'cancelled') return { text: `I cancelled ${named}.`, confirmed: true };
      if (outcome === 'already_cancelled')
        return {
          text: `The “${label(target.name)}” ${kind} is already cancelled.`,
          confirmed: true,
        };
      if (outcome === 'status' || outcome === 'terminal')
        return {
          text: `The “${label(target.name)}” ${kind} is ${label(status)}.`,
          confirmed: true,
        };
    }
    if (outcome === 'choose' && matches?.length) {
      return {
        text: [
          `Which ${kind} do you mean? Use its exact name or ID.`,
          ...matches.map((item) => `- ${label(item.name)} (${label(item.id)})`),
        ].join('\n'),
        confirmed: true,
      };
    }
    if (outcome === 'not_found')
      return { text: `I couldn’t find a saved ${kind} matching that name.`, confirmed: true };
    if (outcome === 'use_another_chat')
      return {
        text: 'Send the cancellation from a separate chat so this goal’s work chat can stop cleanly.',
        confirmed: true,
      };
    if (outcome === 'protected')
      return {
        text: 'Open the research assignment to manage its work and permissions.',
        confirmed: true,
      };
    if (outcome === 'lookup_limit')
      return {
        text: `Open the ${kind === 'goal' ? 'Goals' : 'Activity'} view to select the record directly.`,
        confirmed: true,
      };
  }
  return {
    text:
      action === 'cancel'
        ? `I couldn’t confirm that the ${kind} was cancelled.`
        : `I couldn’t confirm the saved status of that ${kind}.`,
    confirmed: false,
  };
}
