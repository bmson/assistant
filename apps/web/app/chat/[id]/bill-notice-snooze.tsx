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
  const [state, setState] = useState<BillNoticeState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<SnoozeChoice>(undefined);
  const request = useRef(0);
  const wake = state?.status === 'snoozed' ? state.receipt?.snoozedUntil : undefined;

  useEffect(() => {
    const refresh = async () => {
      const ticket = ++request.current;
      try {
        const value = await savedBillNoticeAction({ conversationId, messageId, cardId });
        if (ticket === request.current) setState(value);
      } catch {
        if (ticket === request.current && wake)
          setError('Could not refresh this notice. Reopen the chat to try again.');
      }
    };
    if (saving) return;
    const timer = wake
      ? window.setTimeout(refresh, Math.max(250, Date.parse(wake) - Date.now() + 100))
      : undefined;
    if (!wake && request.current === 0) void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [conversationId, messageId, cardId, saving, wake]);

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
      {error ? <p role="status">{error}</p> : null}
    </>
  );
}
