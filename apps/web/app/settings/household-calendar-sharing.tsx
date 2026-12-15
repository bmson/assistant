import { revalidatePath } from 'next/cache';
import { authMode, requireOwner } from '@/auth';
import { sharingUsage } from '@/lib/household-calendar-sharing-http';
import { getAgentTimezone, householdCalendarConsentRuntime } from '@/lib/server';
import { btn, SectionHeading } from '@/lib/ui';

async function createInvitation(form: FormData) {
  'use server';
  if (authMode === 'dev-bypass') throw new Error('Sign in to manage household Calendar sharing.');
  await requireOwner();
  const service = await householdCalendarConsentRuntime();
  if (!service) throw new Error('Household Calendar preview is unavailable.');
  await service.invite(form.get('email'));
  revalidatePath('/settings');
}

export async function HouseholdCalendarSharing() {
  if (authMode === 'dev-bypass') return null;
  const service = await householdCalendarConsentRuntime();
  if (!service) return null;
  const settings = await service.ownerSettings();
  const review = settings.coverage
    ? await getAgentTimezone(true)
        .then((zone) => service.tomorrowCoverageLink(zone))
        .catch(() => undefined)
    : null;
  return (
    <section id="household-calendar-sharing" className="grid gap-4">
      <SectionHeading title="Household Calendar sharing" />
      <p>{sharingUsage}</p>
      <p>
        {settings.account ? `${settings.account} · ` : ''}
        {settings.grant
          ? `${settings.grant.label} · ${settings.grant.visibility === 'busy' ? 'Busy times only' : 'Titles and times'}`
          : 'Off'}
      </p>
      <ul>
        {(
          [
            ['Agenda', settings.agenda],
            ['Scheduled briefing', settings.briefing],
            ['Caregiver coverage', settings.coverage],
          ] as const
        ).map(([label, grant]) => (
          <li key={label}>
            {label} ·{' '}
            {grant
              ? `${grant.label} · ${grant.visibility === 'busy' ? 'Busy times only' : 'Titles and times'}`
              : 'Off'}
          </li>
        ))}
        <li>
          Confirmed care times ·{' '}
          {settings.confirmedCare
            ? settings.confirmedCare.active
              ? settings.confirmedCare.intervals.length
                ? 'Shared for school and care planning'
                : 'No confirmed care in the shared window'
              : 'Expired'
            : 'Off'}
          {settings.confirmedCare && (
            <div>
              Window (UTC){' '}
              <time dateTime={settings.confirmedCare.window.timeMin}>
                {settings.confirmedCare.window.timeMin}
              </time>
              {' to '}
              <time dateTime={settings.confirmedCare.window.timeMax}>
                {settings.confirmedCare.window.timeMax}
              </time>
            </div>
          )}
        </li>
      </ul>
      {settings.coverage &&
        (review ? (
          <div className="grid justify-items-start gap-2">
            <a className={btn.outline} href={review.href}>
              Compare busy times for {review.day}
            </a>
            <p>
              Check where Work overlaps the shared calendar. Busy times don’t confirm who can help.
            </p>
          </div>
        ) : (
          <p>
            {review === undefined
              ? 'Couldn’t check calendar access. Reload Settings to try again.'
              : 'Select a Work free/busy calendar to compare busy times.'}
          </p>
        ))}
      <form action={createInvitation} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          Other adult’s Google account
          <input type="email" name="email" autoComplete="off" required maxLength={254} />
        </label>
        <button type="submit" className={btn.outline}>
          Create sign-in link
        </button>
      </form>
      {settings.invitation && (
        <label className="grid gap-1">
          Sign-in link for {settings.invitedEmail}
          <input type="url" readOnly value={settings.invitation} />
        </label>
      )}
      {settings.grant && (
        <a className={btn.outline} href="/api/household-calendar-sharing?view=preview">
          Preview shared Calendar
        </a>
      )}
    </section>
  );
}
