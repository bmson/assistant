'use client';

import { useEffect, useRef, useState } from 'react';
import { savedSnoozeTimeLabel } from '@/lib/saved-card-time';

type State = (
  | { status: 'active'; canSnooze?: boolean }
  | { status: 'done' }
  | { status: 'snoozed'; canDone?: boolean; receipt: { snoozedUntil: string } }
  | { status: 'review' }
) & { operationReceipt?: { status?: 'snoozed' } };
type Action = 'done' | 'snooze';

export function CommitmentCardAction({
  conversationId,
  messageId,
  cardId,
  timeZone,
}: {
  conversationId: string;
  messageId: string;
  cardId: string;
  timeZone: string;
}) {
  const endpoint = `/api/mobile/v1/chat/commitment-card?${new URLSearchParams({ conversationId, messageId, cardId })}`;
  const [state, setState] = useState<State | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inflight = useRef(false);
  const revision = useRef(0);
  const wake = state?.status === 'snoozed' ? state.receipt.snoozedUntil : undefined;

  useEffect(() => {
    let disposed = false;
    const refresh = () => {
      if (inflight.current) return;
      const startedAt = ++revision.current;
      void read(endpoint)
        .then((next) => {
          if (!disposed && startedAt === revision.current) setState(next);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.removeEventListener('focus', refresh);
    };
  }, [endpoint]);

  useEffect(() => {
    if (!wake) return;
    let disposed = false;
    const timer = window.setTimeout(
      () => {
        if (inflight.current) return;
        const startedAt = ++revision.current;
        void read(endpoint)
          .then((next) => {
            if (!disposed && startedAt === revision.current) setState(next);
          })
          .catch(() => {});
      },
      Math.min(60 * 60_000, Math.max(250, Date.parse(wake) - Date.now() + 250)),
    );
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [endpoint, wake]);

  async function decide(action: Action) {
    if (inflight.current) return;
    inflight.current = true;
    revision.current += 1;
    setPending(true);
    setFailed(false);
    try {
      const saved = await read(endpoint, action).catch(() => read(endpoint));
      setState(saved);
      setFailed(
        action === 'snooze'
          ? saved?.status !== 'snoozed' && saved?.operationReceipt?.status !== 'snoozed'
          : saved?.status !== 'done',
      );
    } catch {
      setFailed(true);
    } finally {
      inflight.current = false;
      setPending(false);
    }
  }

  const actionClass = 'rounded-lg border border-edge px-3 py-2 text-sm';
  const wakeLabel =
    state?.status === 'snoozed'
      ? savedSnoozeTimeLabel(state.receipt.snoozedUntil, timeZone)
      : undefined;
  return (
    <>
      {state?.status === 'done' ? <p role="status">Done</p> : null}
      {state?.status === 'snoozed' ? (
        <p role="status">
          {wakeLabel ? `Reminder snoozed until ${wakeLabel}` : 'Reminder snoozed'}
        </p>
      ) : null}
      {state?.status === 'review' ? (
        <p role="status">Review the current commitment. This saved card may be out of date.</p>
      ) : null}
      {state?.status === 'active' || (state?.status === 'snoozed' && state.canDone) ? (
        <div className="flex flex-wrap gap-2">
          {state.status === 'active' && state.canSnooze ? (
            <button
              type="button"
              className={actionClass}
              disabled={pending}
              onClick={() => decide('snooze')}
            >
              Snooze 1 hour
            </button>
          ) : null}
          <button
            type="button"
            className={actionClass}
            disabled={pending}
            onClick={() => decide('done')}
          >
            {pending ? 'Saving…' : 'Mark done'}
          </button>
        </div>
      ) : null}
      {failed ? (
        <p role="status">Couldn’t confirm the change. Reopen the saved card to check.</p>
      ) : null}
    </>
  );
}

async function read(endpoint: string, action?: Action): Promise<State | null> {
  const result = await fetch(
    endpoint,
    action
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action === 'snooze' ? { action } : {}),
          cache: 'no-store',
        }
      : { cache: 'no-store' },
  );
  if (result.status === 404) return null;
  if (!result.ok) throw new Error('Commitment card unavailable');
  const state = await result.json();
  if (state.status === 'active' || state.status === 'done' || state.status === 'review')
    return state;
  return state.status === 'snoozed' && Number.isFinite(Date.parse(state.receipt?.snoozedUntil))
    ? state
    : null;
}
