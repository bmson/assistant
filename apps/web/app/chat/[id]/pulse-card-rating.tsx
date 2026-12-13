'use client';

import type {
  PulseCardRatingChoice,
  PulseCardRatingReceipt,
  PulseCardRatingTarget,
  PulseCardVerdict,
  PulseMailFeedbackReason,
  PulseMailFeedbackReceipt,
} from '@assistant/persistence';
import { useEffect, useRef, useState } from 'react';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { reasonLabels } from './pulse-mail-actions';

const choices = [
  ['useful', 'Useful'],
  ['not_useful', 'Not useful'],
] as const;

export function PulseCardRating({
  conversationId,
  messageId,
  cardId,
  reasoned,
  question = 'Was this card useful?',
}: Omit<PulseCardRatingTarget, 'agentId'> & { reasoned: boolean; question?: string }) {
  const [receipt, setReceipt] = useState<PulseCardRatingReceipt>();
  const [feedback, setFeedback] = useState<PulseMailFeedbackReceipt>();
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState<PulseMailFeedbackReason>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const inFlight = useRef(false);
  const retry = useRef<PulseCardRatingChoice | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void pulseCardRatingAction({ conversationId, messageId, cardId }).then(
      (result) => {
        if (active && result) {
          setReceipt(result.receipt);
          setFeedback(result.feedback);
        }
      },
      () => {
        if (active) setStatus('Could not load the card rating. Reopen the card to retry.');
      },
    );
    return () => {
      active = false;
    };
  }, [conversationId, messageId, cardId]);

  async function save(verdict: PulseCardVerdict, selectedReason?: PulseMailFeedbackReason) {
    if (!receipt || inFlight.current) return;
    const choice = retry.current;
    const submission =
      choice?.verdict === verdict &&
      choice.reason === selectedReason &&
      choice.expectedRevision === receipt.revision
        ? choice
        : {
            verdict,
            expectedRevision: receipt.revision,
            operationId: crypto.randomUUID(),
            ...(selectedReason ? { reason: selectedReason } : {}),
          };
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
      setFeedback(result.feedback);
      setEditing(false);
      setReason(undefined);
      setStatus(result.conflict ? 'The rating changed. Review the saved choice.' : 'Rating saved.');
    } catch {
      const saved = selectedReason
        ? await pulseCardRatingAction({ conversationId, messageId, cardId }).catch(() => null)
        : null;
      if (
        saved?.feedback?.reason === selectedReason &&
        saved?.feedback?.operationId === submission.operationId
      ) {
        setReceipt(saved.receipt);
        setFeedback(saved.feedback);
        setEditing(false);
        setReason(undefined);
        retry.current = undefined;
        setStatus('Rating saved.');
      } else {
        setStatus('Could not confirm the rating. Try the same choice again.');
      }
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
          <legend className="text-sm text-muted">{question}</legend>
          {choices.map(([verdict, label]) => (
            <button
              key={verdict}
              type="button"
              aria-pressed={receipt.verdict === verdict}
              disabled={pending}
              onClick={() => {
                if (verdict === 'not_useful' && reasoned && !feedback) setEditing(true);
                else void save(verdict);
              }}
              className="rounded-md border border-edge px-3 py-2 text-sm text-strong aria-pressed:border-accent aria-pressed:font-semibold disabled:opacity-60"
            >
              {label}
            </button>
          ))}
        </fieldset>
      ) : null}
      {editing ? (
        <fieldset disabled={pending} className="mt-2 flex flex-wrap items-center gap-2">
          <legend className="text-sm text-muted">Why wasn’t this useful?</legend>
          <select
            aria-label="Feedback reason"
            value={reason ?? ''}
            onChange={(event) =>
              setReason((event.target.value as PulseMailFeedbackReason) || undefined)
            }
            className="rounded-md border border-edge bg-surface px-2 py-2 text-sm"
          >
            <option value="">Choose a reason</option>
            {Object.entries(reasonLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <button type="button" disabled={!reason} onClick={() => void save('not_useful', reason)}>
            Save feedback
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(false);
              setReason(undefined);
            }}
          >
            Cancel
          </button>
        </fieldset>
      ) : null}
      {feedback ? (
        <p className="text-sm text-muted">Reason saved · {reasonLabels[feedback.reason]}</p>
      ) : null}
      <p role="status" className="text-sm text-muted">
        {status}
      </p>
    </div>
  );
}
