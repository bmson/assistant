'use client';

import { useEffect, useRef, useState } from 'react';

type Status = 'available' | 'expected' | 'reviewed';

async function read(endpoint: string, apply = false, signal?: AbortSignal): Promise<Status | null> {
  const result = await fetch(endpoint, {
    ...(apply
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      : {}),
    cache: 'no-store',
    signal,
  });
  if (result.status === 404) return null;
  if (!result.ok) throw new Error('Security review unavailable');
  const { status } = await result.json();
  return status === 'available' || status === 'expected' || status === 'reviewed' ? status : null;
}

export function SecurityCardAction({
  conversationId,
  messageId,
  cardId,
}: {
  conversationId: string;
  messageId: string;
  cardId: string;
}) {
  const endpoint = `/api/mobile/v1/chat/security-card?${new URLSearchParams({ conversationId, messageId, cardId })}`;
  const [status, setStatus] = useState<Status | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void read(endpoint, false, controller.signal)
      .then(setStatus)
      .catch(() => {});
    return () => controller.abort();
  }, [endpoint]);

  async function markExpected() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(false);
    try {
      const saved = await read(endpoint, true).catch(() => read(endpoint));
      setStatus(saved);
      setError(saved === null || saved === 'available');
    } catch {
      setError(true);
    } finally {
      setSaving(false);
      inFlight.current = false;
    }
  }

  return (
    <div className="mt-3">
      {status === 'available' ? (
        <button
          type="button"
          className="rounded-lg border border-edge px-3 py-2 text-sm"
          disabled={saving}
          onClick={markExpected}
        >
          {saving ? 'Saving…' : 'Mark expected'}
        </button>
      ) : null}
      {status === 'expected' ? <p role="status">Marked expected</p> : null}
      {status === 'reviewed' ? <p role="status">Already reviewed</p> : null}
      {error ? (
        <p role="status">This decision could not be confirmed. Reopen the notice to check.</p>
      ) : null}
    </div>
  );
}
