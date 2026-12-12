'use client';

import type {
  BillNoticeScope,
  BillNoticeState,
  BillNoticeSnooze as SnoozeChoice,
} from '@assistant/persistence';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { savedBillNoticeAction } from '@/app/chat/bill-notice-actions';
import { chip } from '@/lib/ui';

export function BillNoticeSnooze({
  conversationId,
  messageId,
  cardId,
  children,
  timeZone,
}: BillNoticeScope & { children: ReactNode; timeZone: string }) {
  const [state, setState] = useState<BillNoticeState | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [refreshFailed, setRefreshFailed] = useState(false);
  const pending = useRef<SnoozeChoice>(undefined);
  const request = useRef(0);
  const wake = state?.status === 'snoozed' ? state.receipt?.snoozedUntil : undefined;

  useEffect(() => {
    if (saving) return;
    let disposed = false;
    let timer: number | undefined;

    function schedule(delay: number) {
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, delay);
    }

    async function refresh() {
      window.clearTimeout(timer);
      const ticket = ++request.current;
      try {
        const value = await savedBillNoticeAction({ conversationId, messageId, cardId });
        if (disposed || ticket !== request.current) return;
        setState(value);
        setRefreshFailed(false);
      } catch {
        if (disposed || ticket !== request.current || state?.status !== 'snoozed') return;
        setRefreshFailed(true);
        schedule(5000);
      }
    }

    // Each canonical readback rearms from the server's remaining duration, even
    // when the saved receipt and wall-clock deadline are unchanged.
    if (state === undefined) void refresh();
    else if (state?.status === 'snoozed') schedule(Math.max(250, state.remainingMs));
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [conversationId, messageId, cardId, saving, state]);

  async function snooze() {
    if (!state || saving || state.status !== 'active') return;
    setSaving(true);
    setError('');
    const ticket = ++request.current;
    const target = { conversationId, messageId, cardId };
    const choice =
      pending.current?.expectedVersion === state.version
        ? pending.current
        : { operationId: crypto.randomUUID(), expectedVersion: state.version };
    pending.current = choice;
    try {
      let value: BillNoticeState | null;
      try {
        value = await savedBillNoticeAction(target, choice);
      } catch {
        value = await savedBillNoticeAction(target);
      }
      if (ticket !== request.current) return;
      setState(value);
      if (value?.receipt?.operationId !== choice.operationId)
        setError('This snooze was not confirmed. The latest notice is shown.');
      else pending.current = undefined;
    } catch {
      if (ticket === request.current) setError('Could not confirm the snooze. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {wake ? (
        <p className="mt-2 text-sm text-muted" role="status">
          Snoozed until{' '}
          {new Intl.DateTimeFormat(undefined, {
            dateStyle: 'medium',
            timeStyle: 'short',
            timeZone,
          }).format(new Date(wake))}
        </p>
      ) : (
        children
      )}
      {state?.status === 'active' ? (
        <button
          type="button"
          className={chip.accent}
          disabled={saving}
          onClick={() => void snooze()}
        >
          {saving ? 'Snoozing…' : 'Snooze for 1 day'}
        </button>
      ) : null}
      {refreshFailed ? <p role="status">Could not refresh this notice. Retrying…</p> : null}
      {error ? <p role="status">{error}</p> : null}
    </>
  );
}
