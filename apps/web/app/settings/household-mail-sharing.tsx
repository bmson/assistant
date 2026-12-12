import { revalidatePath } from 'next/cache';
import { authMode, isAuthed, requireOwner } from '@/auth';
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
  const schoolForms =
    service && (await isAuthed()) ? await service.schoolForms().catch(() => undefined) : undefined;
  const distinctSchoolForms = new Map(
    schoolForms?.map((form) => [JSON.stringify([form.formName, form.cutoffDate]), form]),
  );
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
      {(schoolAddon || schoolForms) && (
        <div>
          <h3>School form deadlines</h3>
          {schoolForms?.length ? (
            <ul>
              {Array.from(distinctSchoolForms, ([key, { formName, cutoffDate }]) => (
                <li key={key}>
                  {formName} · Due <time dateTime={cutoffDate}>{cutoffDate}</time> ·
                  Participant-shared
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {schoolForms === null
                ? 'School deadline sharing is off.'
                : schoolForms === undefined
                  ? 'Couldn’t verify school deadline sharing.'
                  : 'No school deadlines shared.'}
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
