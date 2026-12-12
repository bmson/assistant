import { revalidatePath } from 'next/cache';
import { authMode, requireOwner } from '@/auth';
import { householdMailRuntime, householdSchoolAddonConfig } from '@/lib/household-mail-runtime';
import { btn, SectionHeading } from '@/lib/ui';
import { HouseholdMailCount } from './household-mail-count';

export async function inviteMailParticipant(form: FormData) {
  'use server';
  if (authMode !== 'passkey' && authMode !== 'google') throw new Error('Sign in first.');
  await requireOwner();
  const service = await householdMailRuntime();
  if (!service) throw new Error('Mail sharing is unavailable.');
  await service.invite(form.get('email'));
  revalidatePath('/settings');
}

export async function HouseholdMailSharing() {
  if (authMode !== 'passkey' && authMode !== 'google') return null;
  const service = await householdMailRuntime().catch(() => undefined);
  if (service === null) return null;
  const settings = await service?.ownerSettings().catch(() => null);
  const schoolAddon = householdSchoolAddonConfig();
  return (
    <section id="household-mail-sharing" className="grid gap-4">
      <SectionHeading title="Household mail sharing" />
      <p>
        The other adult can share one unread count for a household logistics label. The count is
        visible only here in Settings.
      </p>
      {settings?.state === 'enabled' ? (
        <HouseholdMailCount />
      ) : (
        <p>{settings ? 'Household mail sharing is off.' : 'Couldn’t verify sharing.'}</p>
      )}
      {(schoolAddon || settings?.schoolEnabled) && (
        <div>
          <h3>School form deadlines</h3>
          {settings?.schoolEnabled ? (
            <HouseholdMailCount kind="school" />
          ) : (
            <p>
              {settings
                ? 'School deadline sharing is off.'
                : 'Couldn’t verify school deadline sharing.'}
            </p>
          )}
        </div>
      )}
      {settings && (
        <form action={inviteMailParticipant} className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1">
            Other adult’s Gmail address
            <input type="email" name="email" autoComplete="off" required maxLength={254} />
          </label>
          <button type="submit" className={btn.outline}>
            Create mail sign-in link
          </button>
        </form>
      )}
      {settings?.invitation && (
        <label className="grid gap-1">
          Sign-in link for {settings.invitedEmail}
          <input type="url" readOnly value={settings.invitation} />
        </label>
      )}
    </section>
  );
}
