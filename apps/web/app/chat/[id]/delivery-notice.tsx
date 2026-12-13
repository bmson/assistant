'use client';

import type { DeliveryNoticeChoice, DeliveryNoticeState } from '@assistant/persistence';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { savedSnoozeTimeLabel } from '@/lib/saved-card-time';

const actionClass =
  'rounded-lg border border-edge bg-raised px-3 py-2 text-sm font-medium text-strong hover:bg-surface disabled:opacity-50';

export function DeliveryNotice({
  conversationId,
  messageId,
  cardId,
  title,
  feedback,
  children,
}: {
  conversationId: string;
  messageId: string;
  cardId: string;
  title: string;
  feedback?: ReactNode;
  children: ReactNode;
}) {
  const query = new URLSearchParams({ conversationId, messageId, cardId });
  const endpoint = `/api/mobile/v1/chat/delivery-notice?${query}`;
  const [state, setState] = useState<DeliveryNoticeState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const inflight = useRef(false);
  const revision = useRef(0);
  const unconfirmed = useRef<DeliveryNoticeChoice | null>(null);

  async function decide(decision: DeliveryNoticeChoice['decision']) {
    if (!state || inflight.current) return;
    const choice = unconfirmed.current ?? {
      decision,
      expectedVersion: state.version,
      operationId: crypto.randomUUID(),
    };
    inflight.current = true;
    revision.current += 1;
    setPending(true);
    setError(false);
    try {
      let result: DeliveryNoticeState | null;
      try {
        result = await readNotice(endpoint, choice);
      } catch {
        result = await readNotice(endpoint);
        if (result && result.version === choice.expectedVersion)
          throw new Error('Decision was not confirmed');
      }
      unconfirmed.current = null;
      setState(result);
    } catch {
      unconfirmed.current = choice;
      setError(true);
    } finally {
      setPending(false);
      inflight.current = false;
    }
  }

  const deadline = state?.status === 'snoozed' ? state.snoozedUntil : null;
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      if (inflight.current) return;
      const startedAt = ++revision.current;
      try {
        const current = await readNotice(endpoint);
        if (!cancelled && startedAt === revision.current) {
          setState(current);
          setError(false);
          if (current?.version !== unconfirmed.current?.expectedVersion) unconfirmed.current = null;
        }
      } catch {
        if (!cancelled && startedAt === revision.current) setError(true);
      }
    };
    // Re-read the durable card on initial display, on return to the tab, and
    // when the local snooze expires. The client never invents an open state.
    const timer = deadline
      ? window.setTimeout(refresh, Math.max(0, Date.parse(deadline) - Date.now()) + 250)
      : undefined;
    if (!deadline) void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [endpoint, deadline]);

  const retryDecision = unconfirmed.current?.decision;
  const compact = state?.status === 'done' || state?.status === 'snoozed';
  const resumeLabel = savedSnoozeTimeLabel(deadline, state?.timeZone);
  return (
    <div>
      {compact ? (
        <div
          className="paper rounded-[var(--radius-card)] border border-edge/70 bg-raised px-4 py-3"
          role="status"
        >
          <p className="text-sm font-medium text-strong">{title}</p>
          <p className="text-sm text-muted">
            {state?.status === 'done'
              ? 'Done'
              : resumeLabel
                ? `Snoozed until ${resumeLabel}`
                : 'Snoozed'}
          </p>
        </div>
      ) : (
        children
      )}
      {state?.status === 'active' ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {retryDecision ? (
            <button
              type="button"
              className={actionClass}
              disabled={pending}
              onClick={() => decide(retryDecision)}
            >
              Retry {retryDecision === 'snooze' ? 'Snooze' : 'Done'}
            </button>
          ) : (
            <>
              {state.canSnooze ? (
                <button
                  type="button"
                  className={actionClass}
                  disabled={pending}
                  onClick={() => decide('snooze')}
                >
                  Snooze 30 min
                </button>
              ) : null}
              <button
                type="button"
                className={actionClass}
                disabled={pending}
                onClick={() => decide('done')}
              >
                Done
              </button>
            </>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="mt-1 text-sm text-muted" role="status">
          Couldn’t confirm the notice. Return to this chat to refresh.
        </p>
      ) : null}
      {feedback}
    </div>
  );
}

async function readNotice(
  endpoint: string,
  choice?: DeliveryNoticeChoice,
): Promise<DeliveryNoticeState | null> {
  const response = await fetch(
    endpoint,
    choice
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(choice),
          cache: 'no-store',
        }
      : { cache: 'no-store' },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Delivery notice unavailable');
  return response.json();
}
