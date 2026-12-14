import { loadConfig } from '@assistant/config';
import {
  type PrivateFinancialActivity as Activity,
  readFirestorePrivateFinancialActivity,
} from '@assistant/firestore/private-financial-activity';
import { authMode, isAuthed } from '@/auth';
import { getFirestoreInstallationStore } from '@/lib/server';
import { cardShellClass } from '@/lib/ui';

export async function PrivateFinancialActivity({ asOf }: { asOf: Date }) {
  if (authMode !== 'google' && authMode !== 'passkey') return null;
  const session = await isAuthed().catch(() => null);
  if (!session) return null;

  let result: Activity;
  try {
    const config = loadConfig();
    if (session.user.email !== config.OWNER_EMAIL) return null;
    result = await readFirestorePrivateFinancialActivity(
      getFirestoreInstallationStore(),
      config.FIRESTORE_AGENT_ID,
      asOf,
    );
  } catch {
    result = { status: 'unavailable' };
  }
  if (result.status === 'off') return null;

  return (
    <section aria-labelledby="private-financial-notices" className={`${cardShellClass} mt-6 p-4`}>
      <h2 id="private-financial-notices" className="text-base font-semibold text-strong">
        Private financial notices
      </h2>
      {result.status === 'unavailable' ? (
        <p className="mt-1 text-sm text-muted">Saved notice counts are unavailable.</p>
      ) : (
        <>
          <p className="mt-1 text-sm text-muted">
            Verified saved notices in the last 24 hours for the current source.
          </p>
          {result.status === 'incomplete' ? (
            <p className="mt-1 text-sm text-muted">Some saved notices could not be verified.</p>
          ) : null}
          <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
            <li>Paychecks · {result.paychecks}</li>
            <li>Unusual charges · {result.charges}</li>
          </ul>
        </>
      )}
    </section>
  );
}
