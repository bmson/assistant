'use client';

import type { SavedEncounterView, TextReceiptView } from '@assistant/persistence';
import {
  CLOSENESS_TIERS,
  type RelationshipCadencePreference,
  relationshipCadencePreference,
} from '@assistant/persistence/relationship-cadence';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { ConfirmedEncounter } from '@/app/people/reconnect-encounter';
import { ReconnectTextReceipt } from '@/app/people/reconnect-text-receipt';

export function ReconnectCadenceForm({
  personId,
  mailbox,
  emails,
  saved,
  encounter,
  textReceipt,
  timeZone,
}: {
  personId: string;
  mailbox: string | null;
  emails: string[];
  saved: RelationshipCadencePreference | null;
  encounter?: SavedEncounterView | null;
  textReceipt?: TextReceiptView | null;
  timeZone?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [confirmed, setConfirmed] = useState(saved);
  const [enabled, setEnabled] = useState(Boolean(saved));
  const [closenessTier, setCloseness] = useState<string>(saved?.closenessTier ?? '');
  const [interval, setInterval] = useState(saved ? String(saved.reconnectEveryDays) : '');
  const [sender, setSender] = useState(saved && emails.includes(saved.sender) ? saved.sender : '');
  const canEnable = mailbox !== null && emails.length > 0;

  function save() {
    const choice = enabled
      ? relationshipCadencePreference.safeParse({
          closenessTier,
          reconnectEveryDays: Number(interval),
          sender,
          mailbox,
        })
      : null;
    if (choice && !choice.success) {
      setStatus({ text: 'Check the selected tier, interval, and email address.', error: true });
      return;
    }
    const value = choice?.data ?? null;
    setStatus(null);
    startTransition(async () => {
      try {
        const response = await fetch('/api/people/reconnect-cadence', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ personId, choice: value, expected: confirmed }),
        });
        const result = await response.json();
        if (!response.ok || result.saved !== true) {
          setStatus({ text: result.error ?? 'The save could not be confirmed.', error: true });
          return;
        }
        setConfirmed(value);
        setStatus({
          text: value ? 'Reconnect cadence saved.' : 'Reconnect cadence turned off.',
          error: false,
        });
        router.refresh();
      } catch {
        setStatus({
          text: 'The save could not be confirmed. Refresh People to check the setting.',
          error: true,
        });
      }
    });
  }

  return (
    <section
      className="mt-6 rounded-xl border border-edge bg-raised p-4"
      aria-labelledby="reconnect-cadence"
    >
      <h2 id="reconnect-cadence" className="font-semibold">
        Reconnect cadence
      </h2>
      <form action={save} className="mt-3 space-y-3 text-sm">
        <fieldset disabled={pending} className="space-y-3">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={enabled}
              disabled={!canEnable && !enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            Suggest reconnecting with this person
          </label>
          {canEnable ? (
            <p className="text-muted">
              Use admitted direct email from the address you choose, received at {mailbox}.
            </p>
          ) : (
            <p className="text-muted">
              A direct mailbox and a confirmed saved email address are needed.
            </p>
          )}
          {enabled && confirmed && confirmed.mailbox !== mailbox ? (
            <p className="text-muted">
              The previously approved mailbox is unavailable. Save with the current mailbox to use
              it, or turn cadence off.
            </p>
          ) : null}
          {enabled && canEnable ? (
            <div className="flex flex-wrap items-end gap-3">
              <label className="grid gap-1">
                Closeness
                <select
                  name="closenessTier"
                  required
                  value={closenessTier}
                  onChange={(event) => setCloseness(event.target.value)}
                  className="rounded border border-edge bg-surface p-2"
                >
                  <option value="" disabled>
                    Choose a tier
                  </option>
                  {CLOSENESS_TIERS.map((tier) => (
                    <option key={tier} value={tier}>
                      {tier[0]?.toUpperCase()}
                      {tier.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1">
                Reconnect every (days)
                <input
                  name="reconnectEveryDays"
                  type="number"
                  required
                  min={1}
                  max={365}
                  value={interval}
                  onChange={(event) => setInterval(event.target.value)}
                  className="w-24 rounded border border-edge bg-surface p-2"
                />
              </label>
              <label className="grid min-w-0 gap-1">
                Email address
                <select
                  name="sender"
                  required
                  value={sender}
                  onChange={(event) => setSender(event.target.value)}
                  className="max-w-full rounded border border-edge bg-surface p-2"
                >
                  <option value="" disabled>
                    Choose an address
                  </option>
                  {emails.map((email) => (
                    <option key={email}>{email}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}
          <button
            type="submit"
            disabled={enabled ? !canEnable : !confirmed}
            className="rounded border border-edge px-3 py-2 font-medium disabled:opacity-50"
          >
            {pending ? 'Saving…' : 'Save cadence'}
          </button>
        </fieldset>
        {status ? <p role={status.error ? 'alert' : 'status'}>{status.text}</p> : null}
      </form>
      {encounter ? (
        <ConfirmedEncounter
          key={encounter.revision}
          personId={personId}
          encounter={encounter}
          timeZone={timeZone}
        />
      ) : null}
      {textReceipt ? (
        <ReconnectTextReceipt
          key={textReceipt.revision}
          personId={personId}
          initial={textReceipt}
          timeZone={timeZone ?? 'UTC'}
        />
      ) : null}
    </section>
  );
}
