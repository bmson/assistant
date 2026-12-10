'use client';

import { useEffect, useRef, useState } from 'react';

type Status = 'active' | 'done';
export function CommitmentCardAction({
  conversationId,
  messageId,
  cardId,
}: {
  conversationId: string;
  messageId: string;
  cardId: string;
}) {
  const endpoint = `/api/mobile/v1/chat/commitment-card?${new URLSearchParams({ conversationId, messageId, cardId })}`;
  const [status, setStatus] = useState<Status | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inflight = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    let disposed = false;
    const refresh = () => {
      if (inflight.current) return;
      const startedAt = ++revision.current;
      void read(endpoint)
        .then((next) => {
          if (!disposed && startedAt === revision.current) setStatus(next);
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

  async function done() {
    if (inflight.current) return;
    inflight.current = true;
    revision.current += 1;
    setPending(true);
    setFailed(false);
    try {
      const saved = await read(endpoint, true).catch(() => read(endpoint));
      setStatus(saved);
      setFailed(saved !== 'done');
    } catch {
      setFailed(true);
    } finally {
      inflight.current = false;
      setPending(false);
    }
  }

  return status === 'done' ? (
    <p role="status">Done</p>
  ) : (
    <>
      {status === 'active' ? (
        <button
          type="button"
          className="rounded-lg border border-edge px-3 py-2 text-sm"
          disabled={pending}
          onClick={done}
        >
          {pending ? 'Saving…' : 'Mark done'}
        </button>
      ) : null}
      {failed ? (
        <p role="status">Couldn’t confirm the change. Reopen the saved card to check.</p>
      ) : null}
    </>
  );
}

async function read(endpoint: string, apply = false): Promise<Status | null> {
  const result = await fetch(
    endpoint,
    apply
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          cache: 'no-store',
        }
      : { cache: 'no-store' },
  );
  if (result.status === 404) return null;
  if (!result.ok) throw new Error('Commitment card unavailable');
  const { status } = await result.json();
  return status === 'active' || status === 'done' ? status : null;
}
