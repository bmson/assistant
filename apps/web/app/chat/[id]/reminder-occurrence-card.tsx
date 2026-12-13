'use client';

import type { ReminderOccurrenceChoice, ReminderOccurrenceState } from '@assistant/persistence';
import { useEffect, useRef, useState } from 'react';
import { savedSnoozeTimeLabel } from '@/lib/saved-card-time';

type Decision = ReminderOccurrenceChoice['decision'];
type Readback = {
  state: ReminderOccurrenceState;
  writesPaused: boolean;
  confirmed: boolean;
} | null;

async function reminderAction(query: string, decision?: Decision): Promise<Readback> {
  const res = await fetch(
    `/api/mobile/v1/chat/reminder-occurrence?${query}`,
    decision && {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision }),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Reminder request failed');
  return res.json();
}

export function ReminderOccurrenceCard({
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
  const [result, setResult] = useState<Readback>(null);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const inFlight = useRef(false);
  const query = new URLSearchParams({ conversationId, messageId, cardId }).toString();

  useEffect(() => {
    let active = true;
    void reminderAction(query).then(
      (saved) => {
        if (active) setResult(saved);
      },
      () => {
        if (active) setStatus('Could not check this reminder.');
      },
    );
    return () => {
      active = false;
    };
  }, [query]);

  async function decide(decision: Decision) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setStatus('');
    try {
      const saved = await reminderAction(query, decision);
      setResult(saved);
      if (!saved?.confirmed) setStatus('This reminder action could not be completed.');
    } catch {
      const saved = await reminderAction(query).catch(() => null);
      if (saved) setResult(saved);
      const expected = decision === 'snooze' ? 'snoozed' : 'done';
      if (saved?.state.status !== expected) setStatus('Could not confirm the reminder action.');
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  if (!result && !status) return null;
  const state = result?.state;
  const open = state?.status === 'open';
  const snoozed = state?.status === 'snoozed';
  const canDone = open || snoozed || state?.status === 'done-only';
  const wake = snoozed ? savedSnoozeTimeLabel(state.wakeAt, timeZone) : undefined;
  const savedStatus = snoozed
    ? wake
      ? `Snoozed until ${wake}.`
      : 'Snoozed.'
    : state?.status === 'done'
      ? 'Done.'
      : state?.status === 'follow-up-sent'
        ? 'Follow-up saved in Chat.'
        : state?.status === 'unavailable'
          ? 'This reminder is no longer available for actions.'
          : '';

  return (
    <div className="mt-3 space-y-2 border-t border-edge/55 pt-3">
      <p className="text-sm text-muted" role="status">
        {[
          savedStatus,
          status,
          canDone && result?.writesPaused ? 'Reminder actions are paused.' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      </p>
      {canDone ? (
        <div className="flex flex-wrap gap-2">
          {open ? (
            <button
              type="button"
              disabled={pending || result?.writesPaused}
              onClick={() => void decide('snooze')}
              className="rounded-md border border-edge px-3 py-2 text-sm disabled:opacity-60"
            >
              Snooze for 1 hour
            </button>
          ) : null}
          <button
            type="button"
            disabled={pending || result?.writesPaused}
            onClick={() => void decide('done')}
            className="rounded-md border border-edge px-3 py-2 text-sm disabled:opacity-60"
          >
            Mark done
          </button>
        </div>
      ) : null}
    </div>
  );
}
