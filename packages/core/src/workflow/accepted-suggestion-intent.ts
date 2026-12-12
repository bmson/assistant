import {
  birthdayGiftPlanOrigin,
  birthdayGiftPlanSource,
  type Records,
  type SuggestionRecord,
} from '@assistant/persistence';
import type { OwnerIntent } from './owner-intent.js';

type TaskRecord = Records['tasks'];

/**
 * Derive the narrow authority created by the owner's acceptance of a saved
 * known-sender reply proposal. The caller must fetch the row with an
 * owner/acceptedTaskId scoped repository lookup before using this function.
 */
export function acceptedKnownSenderReplyIntent(input: {
  task: Pick<TaskRecord, 'id' | 'agentId' | 'trust' | 'trigger' | 'type'>;
  proposal: Pick<
    SuggestionRecord,
    'id' | 'agentId' | 'acceptedTaskId' | 'status' | 'origin' | 'sourceRef' | 'proposedAction'
  > | null;
}): OwnerIntent | null {
  const { task, proposal } = input;
  const trigger = task.trigger as {
    source?: unknown;
    payload?: { suggestionId?: unknown; instruction?: unknown; taintedOrigin?: unknown };
  } | null;
  const payload = trigger?.payload;
  if (
    !proposal ||
    task.type !== 'adhoc' ||
    task.trust !== 'owner' ||
    trigger?.source !== 'internal' ||
    payload?.taintedOrigin !== true ||
    proposal.status !== 'accepted' ||
    proposal.acceptedTaskId !== task.id ||
    proposal.agentId !== task.agentId ||
    proposal.origin !== 'known_sender_reply' ||
    !proposal.sourceRef.startsWith('known-sender-reply:') ||
    payload.suggestionId !== proposal.id ||
    payload.instruction !== proposal.proposedAction
  )
    return null;

  return {
    sourceActor: 'owner',
    requestKind: 'new_request',
    // The scope comes from the durable acceptance receipt; the exact proposal
    // remains in the model window and is separately marked tainted.
    ownerAuthoredText: 'The owner accepted the saved known-sender reply proposal.',
    externalText: proposal.proposedAction,
    authorizedScopes: ['external_send'],
    separation: 'clear',
  };
}

/** A durable acceptance grants only the exact birthday-pack proposal a chance to park for approval. */
export function acceptedBirthdayGiftPlanKey(
  input: Parameters<typeof acceptedKnownSenderReplyIntent>[0],
): string | null {
  const { task, proposal } = input;
  const trigger = task.trigger as {
    source?: unknown;
    payload?: { suggestionId?: unknown; instruction?: unknown; taintedOrigin?: unknown };
  } | null;
  const payload = trigger?.payload;
  if (
    !proposal ||
    task.type !== 'adhoc' ||
    task.trust !== 'owner' ||
    trigger?.source !== 'internal' ||
    payload?.taintedOrigin !== true ||
    payload.suggestionId !== proposal.id ||
    payload.instruction !== proposal.proposedAction ||
    proposal.status !== 'accepted' ||
    proposal.acceptedTaskId !== task.id ||
    proposal.agentId !== task.agentId ||
    proposal.origin !== birthdayGiftPlanOrigin
  )
    return null;
  const key = `birthday-gift-plan:${proposal.sourceRef.slice(-64)}`;
  return birthdayGiftPlanSource(task.agentId, key) === proposal.sourceRef ? key : null;
}

/** An accepted booking can request exact Calendar approval, without granting a send scope. */
export function acceptedBookingCalendarProposal(input: {
  task: Parameters<typeof acceptedKnownSenderReplyIntent>[0]['task'];
  proposal: SuggestionRecord | null;
}): { title: string; start: string; end?: string; allDay: boolean } | null {
  const { task, proposal } = input;
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: {
      suggestionId?: unknown;
      instruction?: unknown;
      taintedOrigin?: unknown;
      bookingOccurrence?: {
        agentId?: unknown;
        bookingKey?: unknown;
        version?: unknown;
        operation?: unknown;
      };
    };
  } | null;
  const payload = trigger?.payload;
  const booking = payload?.bookingOccurrence;
  if (
    !proposal ||
    task.type !== 'adhoc' ||
    task.trust !== 'owner' ||
    trigger?.source !== 'internal' ||
    trigger.externalEventId !== `suggestion:${proposal.id}` ||
    payload?.taintedOrigin !== true ||
    payload.suggestionId !== proposal.id ||
    payload.instruction !== proposal.proposedAction ||
    proposal.status !== 'accepted' ||
    proposal.acceptedTaskId !== task.id ||
    proposal.agentId !== task.agentId ||
    proposal.origin !== 'briefing' ||
    !proposal.bookingKey ||
    !Number.isSafeInteger(proposal.bookingVersion) ||
    proposal.bookingCancellation ||
    !booking ||
    booking.agentId !== task.agentId ||
    booking.bookingKey !== proposal.bookingKey ||
    booking.version !== proposal.bookingVersion ||
    booking.operation !== undefined ||
    !proposal.sourceRef.startsWith(
      `booking:${proposal.bookingKey}:${proposal.bookingVersion}:event_start:`,
    )
  )
    return null;

  const allDay =
    /^Create an all-day calendar event on the owner's own calendar with no attendees for: ([\s\S]+)\. Use start (\d{4}-\d{2}-\d{2}), exclusive end (\d{4}-\d{2}-\d{2}), and allDay true\. This came from an email from [\s\S]+\. Check the calendar first; update only the exact matching booking and do nothing if it is already current\.$/.exec(
      proposal.proposedAction,
    );
  if (allDay?.[1] && allDay[2] && allDay[3]) {
    return { title: allDay[1], start: allDay[2], end: allDay[3], allDay: true };
  }
  const timed =
    /^Create a calendar event on the owner's own calendar with no attendees for: ([\s\S]+)\. It starts at (\S+?)(?: \([^)]*\))?\. This came from an email from [\s\S]+\. Check the calendar first; update only the exact matching booking and do nothing if it is already current\.$/.exec(
      proposal.proposedAction,
    );
  if (!timed?.[1] || !timed[2] || !Number.isFinite(Date.parse(timed[2]))) return null;
  return { title: timed[1], start: timed[2], allDay: false };
}
