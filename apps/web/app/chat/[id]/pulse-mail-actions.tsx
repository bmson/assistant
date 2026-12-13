'use client';

import type { PulseMailFeedbackReason } from '@assistant/persistence';
import { useEffect, useRef, useState } from 'react';
import { savedSnoozeTimeLabel } from '@/lib/saved-card-time';
import { chip } from '@/lib/ui';

type Decision = 'snooze' | 'resolve' | 'reopen';

type State = {
  version: number;
  status: 'open' | 'snoozed' | 'done';
  lastDecision: Decision | 'confirm_open' | null;
  snoozedUntil: string | null;
};

export const reasonLabels: Record<PulseMailFeedbackReason, string> = {
  already_knew: 'Already knew',
  wrong_or_outdated: 'Wrong or outdated',
  not_relevant: 'Not relevant',
};
type Feedback = { reason: PulseMailFeedbackReason; operationId: string };
type Readback = { state: State | null; confirmed: boolean; feedback?: Feedback | null };

export function PulseMailActions({
  conversationId,
  messageId,
  timeZone,
}: {
  conversationId: string;
  messageId: string;
  timeZone: string;
}) {
  const url = `/api/mobile/v1/chats/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/mail-obligation`;
  const [state, setState] = useState<State | null>();
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>();
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState<PulseMailFeedbackReason>();
  const submission = useRef<Feedback>(undefined);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const wake = state?.status === 'snoozed' ? state.snoozedUntil : null;
  const wakeLabel = savedSnoozeTimeLabel(wake, timeZone);

  async function read(init?: RequestInit): Promise<Readback> {
    const response = await fetch(url, { cache: 'no-store', ...init });
    if (!response.ok) throw new Error('Card state unavailable');
    return response.json();
  }

  useEffect(() => {
    const refresh = async () => {
      if (inFlight.current) return;
      const current = ++generation.current;
      try {
        const result = await fetch(url, { cache: 'no-store' });
        if (!result.ok) throw new Error('Card state unavailable');
        const value: Readback = await result.json();
        if (generation.current === current) {
          setState(value.state);
          setFeedback(value.feedback);
        }
      } catch {
        if (generation.current === current) {
          setState(undefined);
          setNotice('Could not check this card. Reload to try again.');
        }
      }
    };
    if (!wake) void refresh();
    const timer = wake
      ? window.setTimeout(refresh, Math.max(250, Date.parse(wake) - Date.now() + 100))
      : undefined;
    window.addEventListener('focus', refresh);
    return () => {
      generation.current++;
      window.removeEventListener('focus', refresh);
      window.clearTimeout(timer);
    };
  }, [url, wake]);

  async function decide(decision: Decision) {
    if (!state || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setNotice('');
    const expectedVersion = state.version;
    const current = ++generation.current;
    try {
      let result: Readback;
      try {
        result = await read({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision, expectedVersion }),
        });
      } catch {
        result = await read();
      }
      if (generation.current !== current) return;
      setState(result.state);
      if (result.state?.version !== expectedVersion + 1 || result.state.lastDecision !== decision)
        setNotice('This change could not be confirmed. The latest state is shown.');
    } catch {
      if (generation.current === current) {
        setState(undefined);
        setNotice('This change could not be confirmed. Reload to check the card.');
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  async function saveFeedback() {
    if (!reason || inFlight.current || feedback) return;
    const choice =
      submission.current?.reason === reason
        ? submission.current
        : { reason, operationId: crypto.randomUUID() };
    submission.current = choice;
    inFlight.current = true;
    setSaving(true);
    setNotice('');
    const current = ++generation.current;
    try {
      let value: Readback;
      try {
        value = await read({
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(choice),
        });
      } catch {
        // Reconcile through a read after a stale reply or an ambiguous write.
        value = await read();
      }
      if (generation.current !== current) return;
      if (value.feedback) {
        setFeedback(value.feedback);
        setEditing(false);
        if (
          value.feedback.operationId !== choice.operationId ||
          value.feedback.reason !== choice.reason
        )
          setNotice('Feedback was already saved for this card.');
      } else setNotice('Could not confirm feedback. You can try saving again.');
    } catch {
      if (generation.current === current)
        setNotice('Could not confirm feedback. Reopen this card to check.');
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {state === null ? (
        <span className="text-sm text-muted">This email no longer has an available action.</span>
      ) : null}
      {state?.status === 'open' ? (
        <>
          <button
            type="button"
            className={chip.accent}
            disabled={saving}
            onClick={() => decide('snooze')}
          >
            Snooze for 1 day
          </button>
          <button
            type="button"
            className={chip.accent}
            disabled={saving}
            onClick={() => decide('resolve')}
          >
            Done
          </button>
        </>
      ) : null}
      {state?.status === 'done' ? (
        <>
          <span role="status" className="text-sm text-muted">
            Marked done
          </span>
          <button
            type="button"
            className={chip.accent}
            disabled={saving}
            onClick={() => decide('reopen')}
          >
            Reopen
          </button>
        </>
      ) : null}
      {state?.status === 'snoozed' ? (
        <span role="status" className="text-sm text-muted">
          {wakeLabel ? `Snoozed until ${wakeLabel}` : 'Snoozed'}
        </span>
      ) : null}
      {feedback ? (
        <span role="status" className="text-sm text-muted">
          Feedback saved · {reasonLabels[feedback.reason]}
        </span>
      ) : feedback === null ? (
        editing ? (
          <fieldset disabled={saving} className="flex w-full flex-wrap items-center gap-2">
            <legend className="mb-1 text-sm">Why wasn’t this useful?</legend>
            {Object.entries(reasonLabels).map(([value, label]) => (
              <label key={value} className="flex items-center gap-1 text-sm">
                <input
                  type="radio"
                  name={`pulse-mail-reason-${messageId}`}
                  checked={reason === value}
                  onChange={() => setReason(value as PulseMailFeedbackReason)}
                />
                {label}
              </label>
            ))}
            <button type="button" className={chip.accent} disabled={!reason} onClick={saveFeedback}>
              Save feedback
            </button>
            <button
              type="button"
              className={chip.accent}
              onClick={() => {
                setEditing(false);
                setReason(undefined);
                setNotice('');
              }}
            >
              Cancel
            </button>
          </fieldset>
        ) : (
          <button
            type="button"
            className={chip.accent}
            disabled={saving}
            onClick={() => setEditing(true)}
          >
            Not useful
          </button>
        )
      ) : null}
      {saving || notice ? (
        <span role="status" className="text-sm text-muted">
          {saving ? 'Saving…' : notice}
        </span>
      ) : null}
    </div>
  );
}
