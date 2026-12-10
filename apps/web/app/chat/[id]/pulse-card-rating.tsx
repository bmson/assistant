'use client';

import type {
  PulseCardRatingChoice,
  PulseCardRatingReceipt,
  PulseCardRatingTarget,
  PulseCardVerdict,
} from '@assistant/persistence';
import { useEffect, useRef, useState } from 'react';
import { pulseCardRatingAction } from '../pulse-rating-actions';

const choices = [
  ['useful', 'Useful'],
  ['not_useful', 'Not useful'],
] as const;

export function PulseCardRating({
  conversationId,
  messageId,
  cardId,
}: Omit<PulseCardRatingTarget, 'agentId'>) {
  const [receipt, setReceipt] = useState<PulseCardRatingReceipt>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const inFlight = useRef(false);
  const retry = useRef<PulseCardRatingChoice | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void pulseCardRatingAction({ conversationId, messageId, cardId }).then(
      (result) => {
        if (active && result) setReceipt(result.receipt);
      },
      () => {
        if (active) setStatus('Could not load the card rating. Reopen the card to retry.');
      },
    );
    return () => {
      active = false;
    };
  }, [conversationId, messageId, cardId]);

  async function save(verdict: PulseCardVerdict) {
    if (!receipt || inFlight.current) return;
    const choice = retry.current;
    const submission =
      choice?.verdict === verdict && choice.expectedRevision === receipt.revision
        ? choice
        : { verdict, expectedRevision: receipt.revision, operationId: crypto.randomUUID() };
    retry.current = submission;
    inFlight.current = true;
    setPending(true);
    setStatus('');
    try {
      const result = await pulseCardRatingAction({ conversationId, messageId, cardId }, submission);
      retry.current = undefined;
      if (!result) {
        setReceipt(undefined);
        setStatus('This card is no longer available for rating.');
        return;
      }
      setReceipt(result.receipt);
      setStatus(result.conflict ? 'The rating changed. Review the saved choice.' : 'Rating saved.');
    } catch {
      setStatus('Could not confirm the rating. Tap the same choice to retry.');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  if (!receipt && !status) return null;
  return (
    <div className="mt-3 border-t border-edge/55 pt-3">
      {receipt ? (
        <fieldset className="flex flex-wrap items-center gap-2">
          <legend className="text-sm text-muted">Was this card useful?</legend>
          {choices.map(([verdict, label]) => (
            <button
              key={verdict}
              type="button"
              aria-pressed={receipt.verdict === verdict}
              disabled={pending}
              onClick={() => void save(verdict)}
              className="rounded-md border border-edge px-3 py-2 text-sm text-strong aria-pressed:border-accent aria-pressed:font-semibold disabled:opacity-60"
            >
              {label}
            </button>
          ))}
        </fieldset>
      ) : null}
      <p role="status" className="text-sm text-muted">
        {status}
      </p>
    </div>
  );
}
