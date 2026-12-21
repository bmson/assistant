'use client';

import type {
  PulseCardRatingChoice,
  PulseCardRatingReceipt,
  PulseCardRatingTarget,
  PulseCardVerdict,
  PulseMailFeedbackReason,
  PulseMailFeedbackReceipt,
} from '@assistant/persistence';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { reasonLabels } from './pulse-mail-actions';

// Let a compact briefing omit items dismissed through their original controls.
export const BriefingDismissal = createContext<((cardId: string) => void) | null>(null);

const CardDismissal = createContext<((explicit: boolean) => void) | null>(null);

/** Keep the saved source and its actions available on demand, including after a reload. */
export function DismissiblePulseCard({
  children,
  dismissedLabel = 'Card dismissed in Chat',
}: {
  children: ReactNode;
  dismissedLabel?: string;
}) {
  const [view, setView] = useState<'normal' | 'dismissed' | 'revealed'>('normal');
  const collapse = useCallback((explicit: boolean) => {
    setView((current) => (explicit || current === 'normal' ? 'dismissed' : current));
  }, []);
  if (view === 'dismissed')
    return (
      <div className="paper flex flex-wrap items-center justify-between gap-x-2 rounded-[var(--radius-card)] border border-edge/70 bg-raised px-3 py-1 text-sm text-strong">
        <span role="status">{dismissedLabel}</span>
        <button
          type="button"
          className="min-h-11 min-w-11 px-2 font-medium text-accent underline"
          onClick={() => setView('revealed')}
        >
          Show card
        </button>
      </div>
    );
  return <CardDismissal.Provider value={collapse}>{children}</CardDismissal.Provider>;
}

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
  compact = false,
}: Omit<PulseCardRatingTarget, 'agentId'> & {
  reasoned: boolean;
  question?: string;
  compact?: boolean;
}) {
  const dismissCard = useContext(CardDismissal);
  const report = useContext(BriefingDismissal);
  const collapse = useCallback(
    (explicit: boolean) => {
      dismissCard?.(explicit);
      report?.(cardId);
    },
    [dismissCard, report, cardId],
  );
  const [dismissed, setDismissed] = useState(false);
  const dismissId = useRef<string | undefined>(undefined);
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
          if (result.dismissal) {
            setDismissed(true);
            collapse(false);
          }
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
  }, [conversationId, messageId, cardId, collapse]);

  async function dismiss() {
    if (!dismissCard || !receipt || inFlight.current) return;
    if (dismissed) return collapse(true);
    const target = { conversationId, messageId, cardId };
    const operationId = dismissId.current ?? crypto.randomUUID();
    dismissId.current = operationId;
    inFlight.current = true;
    setPending(true);
    setStatus('');
    try {
      const saved = await dismissPulseCardAction(target, operationId).catch(
        async () => (await pulseCardRatingAction(target).catch(() => null))?.dismissal,
      );
      if (saved?.operationId === operationId) {
        collapse(true);
      } else if (saved) {
        // An independent dismissal already won. Check the current saved state.
        const read = await pulseCardRatingAction(target);
        if (read?.dismissal?.operationId === saved.operationId) collapse(true);
        else setStatus('Could not confirm dismissal. Reopen the card to check.');
      } else {
        setStatus('Could not confirm dismissal. Reopen the card or try again.');
      }
    } catch {
      setStatus('Could not confirm dismissal. Reopen the card to check.');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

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
  const controls = (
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
      {receipt && dismissCard && !editing ? (
        <button
          type="button"
          disabled={pending}
          className="min-h-11 text-sm text-muted underline disabled:opacity-60"
          title="Collapse this card in Chat. Reminders and ratings stay the same."
          onClick={() => void dismiss()}
        >
          {dismissed ? 'Hide card' : 'Dismiss card'}
        </button>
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
  if (!compact) return controls;
  return (
    <details className="text-sm">
      <summary className="min-h-11 cursor-pointer py-3 text-muted">Feedback</summary>
      {controls}
    </details>
  );
}
