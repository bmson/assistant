'use client';

import type { EncounterOption, SavedEncounterView } from '@assistant/persistence';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

function encounterDate(occurredAt: string, timeZone?: string) {
  const date = new Date(occurredAt);
  const settings = { dateStyle: 'long' } as const;
  try {
    return new Intl.DateTimeFormat('en-US', { ...settings, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...settings, timeZone: 'UTC' }).format(date);
  }
}

async function submit(command: Record<string, unknown>) {
  const response = await fetch('/api/people/reconnect-encounter', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'The encounter could not be checked.');
  return body as { options?: EncounterOption[]; saved?: boolean };
}

export function ConfirmCalendarEncounter({
  calendarId,
  eventId,
  start,
  originalStartTime,
  timeZone,
}: {
  calendarId: string;
  eventId: string;
  start: string;
  originalStartTime?: string;
  timeZone?: string;
}) {
  const [options, setOptions] = useState<EncounterOption[] | null>(null);
  const [selected, setSelected] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState(false);
  const [pending, run] = useTransition();
  const hint = { calendarId, eventId, start, originalStartTime };
  const option = options?.find((person) => person.personId === selected);
  function act() {
    const reviewed = option;
    setError(false);
    setStatus('');
    run(async () => {
      try {
        if (reviewed) {
          const result = await submit({
            action: 'confirm',
            ...hint,
            personId: reviewed.personId,
            review: reviewed.review,
          });
          if (!result.saved) throw new Error('Reopen People to check the result.');
          setOptions(null);
          setSelected('');
          setStatus('Encounter confirmed. View Reconnect cadence in People.');
          return;
        }
        const result = await submit({ action: 'review', ...hint });
        setOptions(result.options ?? []);
        if (!result.options?.length)
          setStatus('No confirmed person with a unique matching email was found for this event.');
      } catch (failure) {
        setError(true);
        setOptions(null);
        setSelected('');
        setStatus(
          failure instanceof Error ? failure.message : 'The encounter could not be checked.',
        );
      }
    });
  }
  return (
    <div className="mt-2 space-y-2 text-xs">
      {options?.length ? (
        <>
          <label className="flex flex-col gap-1">
            Who did you meet?
            <select
              value={selected}
              disabled={pending}
              onChange={(event) => setSelected(event.target.value)}
              className="rounded border border-edge bg-raised p-2"
            >
              <option value="">Choose a saved person</option>
              {options.map((person) => (
                <option key={person.personId} value={person.personId}>
                  {person.name} ({person.email})
                </option>
              ))}
            </select>
          </label>
          {option ? (
            <p>
              You met {option.name} on {encounterDate(option.occurredAt, timeZone)}.
              {option.replaces ? ' Saving replaces their previous encounter confirmation.' : ''}
            </p>
          ) : null}
        </>
      ) : null}
      <button
        type="button"
        className="underline disabled:opacity-50"
        onClick={act}
        disabled={pending || (Boolean(options?.length) && !option)}
      >
        {pending ? 'Checking…' : option ? 'Confirm we met' : 'Review past encounter'}
      </button>
      {status ? <p role={error ? 'alert' : 'status'}>{status}</p> : null}
    </div>
  );
}

export function ConfirmedEncounter({
  personId,
  encounter,
  timeZone,
}: {
  personId: string;
  encounter: SavedEncounterView;
  timeZone?: string;
}) {
  const router = useRouter();
  const [withdrawn, setWithdrawn] = useState(encounter.state === 'withdrawn');
  const [error, setError] = useState('');
  const [pending, run] = useTransition();

  return (
    <div className="mt-4 space-y-2 border-t border-edge pt-3 text-sm">
      <p>
        {withdrawn
          ? 'Encounter confirmation withdrawn.'
          : `You confirmed meeting on ${encounterDate(encounter.occurredAt, timeZone)}.`}
      </p>
      {!withdrawn ? (
        <>
          <p className="text-muted">
            {encounter.state === 'unavailable'
              ? 'Calendar access is unavailable. This encounter is excluded from reconnect suggestions.'
              : 'This encounter can be used to calculate when to reconnect.'}
          </p>
          <button
            type="button"
            className="underline disabled:opacity-50"
            disabled={pending}
            onClick={() => {
              setError('');
              run(async () => {
                try {
                  const result = await submit({
                    action: 'withdraw',
                    personId,
                    revision: encounter.revision,
                  });
                  if (!result.saved) throw new Error('Reopen People to check the result.');
                  setWithdrawn(true);
                  router.refresh();
                } catch (failure) {
                  setError(
                    failure instanceof Error
                      ? failure.message
                      : 'Withdrawal could not be confirmed.',
                  );
                }
              });
            }}
          >
            {pending ? 'Withdrawing…' : 'Withdraw confirmation'}
          </button>
        </>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
