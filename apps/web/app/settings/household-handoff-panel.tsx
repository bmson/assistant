'use client';

import { useActionState } from 'react';
import { btn, SectionHeading } from '@/lib/ui';
import { changeHouseholdHandoff } from './household-handoff-action';

type Settings = {
  plan: { revision: string; sharing: boolean; invitation: string; expired: boolean } | null;
  appointments: { id: string; title: string; start: string }[];
  adults: { id: string; name: string; phone: string }[];
  calendars: string[];
  ready: boolean;
};

export function HouseholdHandoffPanel({ initial }: { initial: Settings }) {
  const [error, action, busy] = useActionState(changeHouseholdHandoff, '');
  const choices = initial.appointments.map(({ id, title, start }) => (
    <option key={id} value={id}>
      {title} ·{' '}
      {new Date(start).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' })}
    </option>
  ));
  return (
    <section id="household-driving" className="grid gap-3">
      <SectionHeading title="Household driving" />
      {initial.plan ? (
        <form action={action} className="grid gap-3">
          <p>
            {initial.plan.expired
              ? 'This driving plan has expired.'
              : initial.plan.sharing
                ? 'Availability and trip origin shared.'
                : 'Waiting for the other adult to share availability and their trip origin.'}
          </p>
          <label className="grid gap-1">
            Private sharing link
            <input
              readOnly
              value={initial.plan.invitation}
              className="rounded border border-edge bg-sunken p-2"
            />
          </label>
          <p>
            Copy this link and give it to the adult you selected. They can use it again to stop
            sharing.
          </p>
          <input type="hidden" name="revision" value={initial.plan.revision} />
          <button className={btn.outline} disabled={busy} name="remove" value="yes" type="submit">
            Remove driving plan
          </button>
        </form>
      ) : initial.ready &&
        initial.appointments.length > 1 &&
        initial.adults.length &&
        initial.calendars.length ? (
        <form action={action} className="grid gap-3">
          <label className="grid gap-1">
            Appointment I’ll keep
            <select name="keeps" required defaultValue="">
              <option value="" disabled>
                Choose an appointment
              </option>
              {choices}
            </select>
          </label>
          <label className="grid gap-1">
            Appointment I’d ask them to cover
            <select name="currentlyCovers" required defaultValue="">
              <option value="" disabled>
                Choose an appointment
              </option>
              {choices}
            </select>
          </label>
          <label className="grid gap-1">
            My starting address
            <input
              className="rounded border border-edge bg-sunken p-2"
              name="ownerOrigin"
              maxLength={180}
              required
            />
          </label>
          <div>
            <p>Calendars to check for my availability</p>
            <ul className="list-inside list-disc">
              {initial.calendars.map((calendar) => (
                <li key={calendar}>{calendar}</li>
              ))}
            </ul>
          </div>
          <label className="grid gap-1">
            Adult and text number
            <select name="recipient" required defaultValue="">
              <option value="" disabled>
                Choose a recipient
              </option>
              {initial.adults.map(({ id, name, phone }) => (
                <option key={id} value={id}>
                  {name} · {phone}
                </option>
              ))}
            </select>
          </label>
          <label className="flex gap-2">
            <input name="confirmOwner" type="checkbox" value="yes" required />I cover both
            appointments now. Use my calendar availability and starting address for this plan.
          </label>
          <button className={btn.outline} disabled={busy} type="submit">
            Save driving plan
          </button>
        </form>
      ) : (
        <p>
          In People and Calendar, confirm both adults’ roles, select a free/busy calendar for
          yourself, and add addresses to the two appointments.
        </p>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
