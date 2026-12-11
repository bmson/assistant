'use client';

import { useCallback, useEffect, useState } from 'react';

type RsvpStatus = {
  status: string;
  mailbox: string;
  organizer: string;
  threadId: string;
  providerRsvpURL?: string;
  choice?: 'accepted' | 'declined';
  approval?: { id: string; shortCode: string; status: string } | null;
  receipt?: { messageId: string; threadId: string } | null;
};

const statusText: Record<string, string> = {
  preparing: 'Preparing approval…',
  approval_pending: 'Awaiting approval',
  not_approved: 'Reply was not approved',
  accepted: 'Accepted',
  declined: 'Declined',
  sent: 'Reply submitted. Invitation status is unconfirmed.',
  unavailable: 'An RSVP action is unavailable. You can review the invitation.',
  unconfirmed: 'Reply status could not be confirmed.',
};

export function InvitationRsvp({
  conversationId,
  messageId,
  signalId,
}: {
  conversationId: string;
  messageId: string;
  signalId: string;
}) {
  const url = `/api/mobile/v1/chats/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/invitation-rsvp?signalId=${encodeURIComponent(signalId)}`;
  const [state, setState] = useState<RsvpStatus>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const read = useCallback(
    async (choice?: 'accepted' | 'declined') => {
      const response = await fetch(
        url,
        choice
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ choice }),
            }
          : { cache: 'no-store' },
      );
      if (!response.ok) throw new Error('Invitation unavailable');
      return (await response.json()) as RsvpStatus;
    },
    [url],
  );
  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const value = await read();
        if (!active) return;
        setState(value);
        if (
          value.status === 'preparing' ||
          value.status === 'approval_pending' ||
          value.status === 'sent'
        )
          timer = setTimeout(refresh, 2500);
      } catch {
        // The source link stays available if this saved row no longer authorizes a reply.
      }
    }
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [read, busy]);

  async function review(choice: 'accepted' | 'declined') {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      setState(await read(choice).catch(() => read()));
      setOpen(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  if (!state) return null;
  if (state.status === 'provider_available') {
    const href = state.providerRsvpURL;
    return href &&
      /^https:\/\/calendar\.google\.com\/calendar\/event\?eid=[A-Za-z0-9_-]{8,512}$/.test(href) ? (
      <a className="mt-2 block text-xs text-accent" href={href} target="_blank" rel="noreferrer">
        Open RSVP in Google Calendar
      </a>
    ) : null;
  }
  return (
    <span className="mt-2 block text-xs text-muted" aria-live="polite">
      {state.status === 'available' && !open ? (
        <button type="button" className="font-medium text-accent" onClick={() => setOpen(true)}>
          Review RSVP
        </button>
      ) : null}
      {open || state.status !== 'available' ? (
        <span className="block break-words">
          From {state.mailbox} to {state.organizer} · Gmail thread {state.threadId}
        </span>
      ) : null}
      {open && state.status === 'available' ? (
        <span className="mt-1 flex flex-wrap gap-3">
          <button type="button" disabled={busy} onClick={() => void review('accepted')}>
            Accept
          </button>
          <button type="button" disabled={busy} onClick={() => void review('declined')}>
            Decline
          </button>
          <button type="button" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </button>
        </span>
      ) : null}
      {statusText[state.status] ? <span className="block">{statusText[state.status]}</span> : null}
      {state.choice ? <span className="block">Choice · {state.choice}</span> : null}
      {state.approval?.status === 'pending' ? (
        <a
          className="block text-accent"
          href={`#approval-${encodeURIComponent(state.approval.id)}`}
        >
          Approval {state.approval.shortCode} · {state.approval.status}
        </a>
      ) : state.approval ? (
        <span className="block">
          Approval {state.approval.shortCode} · {state.approval.status}
        </span>
      ) : null}
      {state.receipt ? (
        <span className="block break-all">Gmail receipt {state.receipt.messageId}</span>
      ) : null}
      {error ? <span className="block">RSVP status could not be confirmed.</span> : null}
    </span>
  );
}
