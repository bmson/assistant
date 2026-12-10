'use client';

import type {
  FamilyOccasionReviewRow,
  FamilyOccasionReview as Review,
} from '@assistant/application/profile';
import { type FormEvent, useRef, useState } from 'react';
import { btn, inputClass } from '@/lib/ui';

const dateLabel = (month: number, day: number) =>
  new Date(Date.UTC(2000, month - 1, day)).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

async function request(body: unknown) {
  const response = await fetch('/api/people/family-occasions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Family occasions are unavailable.');
  return data;
}

type AssignedDate = { contactId: string; month: number; day: number };

function ShippingLead({
  contactId,
  shipping,
}: {
  contactId: string;
  shipping: NonNullable<FamilyOccasionReviewRow['shipping']>;
}) {
  const [saved, setSaved] = useState(shipping);
  const [days, setDays] = useState(shipping.leadDays?.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const leadDays = days.trim() ? Number(days) : null;
      const receipt = await request({
        action: 'shipping-lead',
        contactId,
        occasionId: saved.occasionId,
        expected: saved.expected,
        shippingLeadDays: leadDays,
      });
      if (
        receipt.id !== saved.occasionId ||
        receipt.shippingLeadDays !== leadDays ||
        typeof receipt.expected !== 'string'
      )
        throw new Error('Refresh to check the saved shipping lead.');
      setSaved({ ...saved, leadDays, expected: receipt.expected });
      setStatus(leadDays === null ? 'Shipping lead removed.' : 'Shipping lead saved.');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Refresh to check the saved shipping lead.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} className="space-y-2 border-t border-edge pt-3">
      <label className="flex flex-col gap-1">
        Gift shipping lead (calendar days, optional)
        <input
          className={`${inputClass} w-24`}
          type="number"
          min={1}
          max={60}
          value={days}
          disabled={busy}
          onChange={(event) => {
            setDays(event.target.value);
            setStatus('');
          }}
        />
      </label>
      <p className="text-muted">
        Enter how many days ahead you plan to ship. Leave blank to remove the reminder.
      </p>
      <button
        type="submit"
        className={btn.outline}
        disabled={busy || days === (saved.leadDays?.toString() ?? '')}
      >
        {busy ? 'Saving…' : 'Save shipping lead'}
      </button>
      {status ? <p role="status">{status}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}

function ReviewRow({
  row,
  assigned,
  refresh,
}: {
  row: FamilyOccasionReviewRow;
  assigned?: AssignedDate;
  refresh: () => Promise<void>;
}) {
  const { person } = row;
  const heading = row.kind === 'anniversary' ? 'Your anniversary' : `${person.name}’s birthday`;
  const [date, setDate] = useState({
    month: assigned ? String(assigned.month) : '',
    day: assigned ? String(assigned.day) : '',
  });
  const [deceased, setDeceased] = useState(row.deceased);
  const [decision, setDecision] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState('');
  const monthInput = useRef<HTMLInputElement>(null);
  const conflicting = row.saved.filter(
    ({ month, day }) => month !== Number(date.month) || day !== Number(date.day),
  );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDecision('saving');
    setError('');
    try {
      await request({
        action: 'confirm',
        contactId: person.id,
        kind: row.kind,
        ...date,
        deceased,
        expected: row.expected,
      });
      setDecision('saved');
    } catch (cause) {
      setDecision('idle');
      setError(
        cause instanceof Error ? cause.message : 'Refresh the review to check the saved date.',
      );
    }
  };

  return (
    <li className="min-w-0 border-t border-edge py-4">
      <details open={!row.alreadyConfirmed || assigned ? true : undefined}>
        <summary className="cursor-pointer text-sm font-medium text-strong">
          {heading}
          {row.kind === 'birthday' && person.relationship ? ` · ${person.relationship}` : ''}
          {row.alreadyConfirmed || decision === 'saved' ? ' · Confirmed' : ''}
          {row.deceased ? ' · Deceased' : ''}
        </summary>
        <div className="mt-3 space-y-3 text-sm">
          {row.saved.length > 0 ? (
            <p className="text-muted">
              Saved dates{' '}
              {row.saved
                .map(
                  ({ month, day, year, confirmed }) =>
                    `${dateLabel(month, day)}${year ? `, ${year}` : ''}${confirmed ? ' (confirmed)' : ''}`,
                )
                .join(', ')}
            </p>
          ) : null}
          {row.candidates.length ? (
            <ul aria-label="Suggested dates" className="space-y-2">
              {row.candidates.map(({ month, day, sources, details }) => (
                <li key={`${month}/${day}`} className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={btn.outline}
                    disabled={decision === 'saving'}
                    onClick={() => {
                      setDate({ month: String(month), day: String(day) });
                      setDecision('idle');
                      monthInput.current?.focus();
                    }}
                  >
                    Use {dateLabel(month, day)}
                  </button>
                  <span className="text-muted">
                    {sources.join(', ')}
                    {details.length ? ` · ${details.join(', ')}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">Enter the date if you know it.</p>
          )}
          {row.kind === 'anniversary' ? (
            <p className="text-muted">Check the annual date if the calendar shows a celebration.</p>
          ) : null}
          {row.shipping && !row.deceased ? (
            <ShippingLead contactId={person.id} shipping={row.shipping} />
          ) : null}
          <form aria-label={`Confirm ${heading}`} onSubmit={submit} className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1">
                Month
                <input
                  ref={monthInput}
                  type="number"
                  min={1}
                  max={12}
                  required
                  disabled={decision === 'saving'}
                  className={`${inputClass} w-24`}
                  value={date.month}
                  onChange={(event) => {
                    setDate({ ...date, month: event.target.value });
                    setDecision('idle');
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                Day
                <input
                  type="number"
                  min={1}
                  max={31}
                  required
                  disabled={decision === 'saving'}
                  className={`${inputClass} w-24`}
                  value={date.day}
                  onChange={(event) => {
                    setDate({ ...date, day: event.target.value });
                    setDecision('idle');
                  }}
                />
              </label>
            </div>
            {row.kind === 'birthday' ? (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={deceased}
                  disabled={decision === 'saving'}
                  onChange={(event) => {
                    setDeceased(event.target.checked);
                    setDecision('idle');
                  }}
                />
                Deceased
              </label>
            ) : null}
            {date.month && date.day && conflicting.length && decision !== 'saved' ? (
              <p className="text-muted">
                {row.kind === 'anniversary'
                  ? 'This replaces the family anniversary on '
                  : 'This replaces the birthday on '}
                {conflicting.map(({ month, day }) => dateLabel(month, day)).join(', ')}.
              </p>
            ) : null}
            <button className={btn.primary} type="submit" disabled={decision !== 'idle'}>
              {decision === 'saving'
                ? 'Confirming…'
                : row.kind === 'birthday'
                  ? 'Confirm birthday'
                  : 'Confirm anniversary'}
            </button>
            {decision === 'saved' ? (
              <p role="status" className="text-strong">
                Confirmed {dateLabel(Number(date.month), Number(date.day))}.
              </p>
            ) : null}
            {error ? (
              <div className="space-y-2">
                <p role="alert">{error}</p>
                <button type="button" className={btn.outline} onClick={() => void refresh()}>
                  Refresh review
                </button>
              </div>
            ) : null}
          </form>
        </div>
      </details>
    </li>
  );
}

export function FamilyOccasionReview() {
  const [review, setReview] = useState<Review | null>(null);
  const [calendar, setCalendar] = useState('');
  const [includeCalendar, setIncludeCalendar] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [assigned, setAssigned] = useState<AssignedDate>();
  const [version, setVersion] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const refresh = async () => {
    setBusy(true);
    setError('');
    try {
      const source = file.current?.files?.[0];
      if (source && source.size > 250_000)
        throw new Error('Choose a Contacts export under 250 KB.');
      const data = await request({
        action: 'review',
        includeCalendar,
        vcard: source ? await source.text() : '',
      });
      setReview(data.review);
      setCalendar(data.calendar);
      setAssigned(undefined);
      setVersion((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Refresh the review to try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6" aria-label="Review family occasions">
      <details>
        <summary className="cursor-pointer font-medium text-strong">
          Review family occasions
        </summary>
        <div className="mt-3 space-y-3 text-sm">
          <p className="text-muted">
            Check birthday and anniversary dates from People, Memory, and calendars. Confirm each
            date you want to keep.
          </p>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={includeCalendar}
              disabled={busy}
              onChange={(event) => {
                setIncludeCalendar(event.target.checked);
                setReview(null);
              }}
            />
            Include dates from my selected Household calendars
          </label>
          <label className="block text-muted">
            Contacts export (.vcf, optional)
            <input
              type="file"
              accept=".vcf,text/vcard"
              ref={file}
              className="mt-1 block max-w-full"
            />
          </label>
          <button
            type="button"
            className={btn.outline}
            disabled={busy}
            onClick={() => void refresh()}
          >
            {busy ? 'Finding dates…' : review ? 'Refresh suggestions' : 'Find dates to review'}
          </button>
          {error ? <p role="alert">{error}</p> : null}
          {review ? (
            <>
              {calendar !== 'available' && calendar !== 'not_requested' ? (
                <p role="status" className="text-muted">
                  {calendar === 'partial'
                    ? 'Some calendar dates may be missing.'
                    : 'Calendar dates are unavailable.'}
                </p>
              ) : null}
              {review.factsIncomplete ? (
                <p className="text-muted">Some older Memory items weren’t searched.</p>
              ) : null}
              {!review.hasOwner ? (
                <p className="text-muted">
                  Add your own People profile to review your anniversary.
                </p>
              ) : null}
              {review.rows.every(({ kind }) => kind !== 'birthday') ? (
                <p className="text-muted">
                  Add family relationships in People to review their birthdays.
                </p>
              ) : null}
              {review.unresolved.length ? (
                <div className="space-y-2">
                  <h3 className="font-medium text-strong">Choose who a date belongs to</h3>
                  {review.unresolved.map(({ name, month, day, source, people }) => (
                    <label key={`${name}-${month}-${day}-${source}`} className="block">
                      {name} · {dateLabel(month, day)} · {source}
                      <select
                        className={`${inputClass} ml-2 max-w-full`}
                        defaultValue=""
                        onChange={(event) => {
                          if (event.target.value)
                            setAssigned({ contactId: event.target.value, month, day });
                        }}
                      >
                        <option value="">Choose a person</option>
                        {people.map(({ id, name: personName, relationship }) => (
                          <option key={id} value={id}>
                            {personName} · {relationship || 'Relationship unknown'}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              ) : null}
              <ul>
                {review.rows.map((row) => (
                  <ReviewRow
                    key={`${version}-${row.person.id}-${row.kind}-${assigned?.contactId === row.person.id ? `${assigned.month}/${assigned.day}` : ''}`}
                    row={row}
                    assigned={assigned?.contactId === row.person.id ? assigned : undefined}
                    refresh={refresh}
                  />
                ))}
              </ul>
            </>
          ) : null}
        </div>
      </details>
    </section>
  );
}
