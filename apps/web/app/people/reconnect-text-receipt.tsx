'use client';

import type { TextReceiptCommand, TextReceiptView } from '@assistant/persistence';
import { useState, useTransition } from 'react';

function receiptDate(value: string, timeZone: string) {
  const date = new Date(value);
  const options = { dateStyle: 'long', timeStyle: 'short' } as const;
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(date);
  }
}

export function ReconnectTextReceipt({
  personId,
  initial,
  timeZone,
}: {
  personId: string;
  initial: TextReceiptView;
  timeZone: string;
}) {
  const [view, setView] = useState(initial);
  const [selected, setSelected] = useState('');
  const [pending, run] = useTransition();
  const [status, setStatus] = useState<{ message: string; error?: boolean } | null>(null);
  const option = view.choices.find(({ receiptId }) => receiptId === selected);

  function decide(command: TextReceiptCommand) {
    setStatus(null);
    run(async () => {
      try {
        const response = await fetch('/api/people/reconnect-text-receipt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ personId, ...command }),
        });
        const result = await response.json();
        if (!response.ok || !result.saved || !result.view)
          throw new Error(result.error ?? 'Reopen People to check what was saved.');
        setView(result.view as TextReceiptView);
        setSelected('');
        const message = {
          confirm: 'Text receipt confirmed.',
          refuse: 'Text receipt refused.',
          'undo-refusal': 'Refusal undone. Review and confirm the receipt to use it.',
          withdraw: 'Text receipt withdrawn.',
        }[command.action];
        setStatus({ message });
      } catch (error) {
        setStatus({
          message:
            error instanceof Error ? error.message : 'Reopen People to check what was saved.',
          error: true,
        });
      }
    });
  }

  const buttonClass = 'rounded border border-edge px-3 py-2 font-medium disabled:opacity-50';
  return (
    <div className="mt-4 space-y-3 border-t border-edge pt-3 text-sm">
      <h3 className="font-medium">Text receipt</h3>
      {view.confirmed ? (
        <div className="space-y-2">
          <p>Last text you confirmed · {receiptDate(view.confirmed.occurredAt, timeZone)}</p>
          {view.confirmed.active ? (
            <p className="text-muted">This receipt can be used for reconnect suggestions.</p>
          ) : (
            <p className="text-muted">
              This receipt is currently unavailable for reconnect suggestions.
            </p>
          )}
          <button
            type="button"
            className={buttonClass}
            disabled={pending}
            onClick={() => decide({ action: 'withdraw', revision: view.revision })}
          >
            Withdraw text receipt
          </button>
        </div>
      ) : null}
      {!view.available ? (
        <p className="text-muted">Personal text history is unavailable.</p>
      ) : view.choices.length ? (
        <label className="grid gap-1">
          Select one synthetic inbound text receipt
          <select
            disabled={pending}
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
            className="rounded border border-edge bg-raised p-2"
          >
            <option value="">Choose a receipt</option>
            {view.choices.map((choice) => (
              <option key={choice.receiptId} value={choice.receiptId}>
                {receiptDate(choice.occurredAt, timeZone)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="text-muted">
          No synthetic receipt matches a unique confirmed number for this person.
        </p>
      )}
      {option ? (
        <>
          <dl className="grid gap-1">
            <div>
              <dt className="inline font-medium">Source </dt>
              <dd className="inline">{option.source}</dd>
            </div>
            <div>
              <dt className="inline font-medium">Person </dt>
              <dd className="inline">
                {option.name} ({option.sender})
              </dd>
            </div>
            <div>
              <dt className="inline font-medium">Originally received </dt>
              <dd className="inline">{receiptDate(option.occurredAt, timeZone)}</dd>
            </div>
          </dl>
          {option.excluded === 'withdrawn' ? (
            <p>This receipt was withdrawn.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {(option.excluded === 'refused'
                ? ([{ action: 'undo-refusal', label: 'Undo refusal' }] as const)
                : ([
                    { action: 'confirm', label: 'Confirm text receipt' },
                    { action: 'refuse', label: 'Refuse text receipt' },
                  ] as const)
              ).map(({ action, label }) => (
                <button
                  key={action}
                  type="button"
                  className={buttonClass}
                  disabled={pending}
                  onClick={() =>
                    decide({ action, token: option.token, receiptId: option.receiptId })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </>
      ) : null}
      {status ? <p role={status.error ? 'alert' : 'status'}>{status.message}</p> : null}
    </div>
  );
}
