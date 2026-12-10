'use client';

import { useActionState } from 'react';
import { btn } from '@/lib/ui';
import { saveWeeklyAudit } from './weekly-audit-actions';

export function WeeklyAuditControls({
  enabled,
  revision,
  calendarId,
}: {
  enabled: boolean;
  revision: string | null;
  calendarId: string | null;
}) {
  const [error, action, pending] = useActionState(saveWeeklyAudit, null);
  if (!enabled && !calendarId) return null;
  return (
    <form action={action} className="grid gap-3 text-sm" aria-label="Weekly calendar audit">
      <input type="hidden" name="revision" value={revision ?? ''} />
      <input type="hidden" name="intent" value={enabled ? 'withdraw' : 'enable'} />
      {enabled ? (
        <p>Weekly audit is enabled. Withdrawing stops collection and hides saved reports.</p>
      ) : (
        <>
          <div className="grid gap-1">
            <label htmlFor="weekly-audit-calendar">Calendar</label>
            <select
              id="weekly-audit-calendar"
              name="calendarId"
              defaultValue=""
              required
              className="rounded border border-edge bg-raised p-2"
            >
              <option value="" disabled>
                Select a calendar
              </option>
              <option value={calendarId ?? ''}>Configured Pulse account’s primary calendar</option>
            </select>
          </div>
          <label className="flex gap-2">
            <input type="checkbox" name="consent" value="yes" required />
            <span>
              I authorize this weekly audit for my own calendar. It has no shared,
              participant-restricted, or restricted work content.
            </span>
          </label>
        </>
      )}
      <div>
        <button type="submit" className={btn.outline} disabled={pending}>
          {enabled ? 'Withdraw weekly audit' : 'Enable weekly audit'}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
