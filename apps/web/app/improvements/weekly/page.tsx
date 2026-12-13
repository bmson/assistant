import { requireOwner } from '@/auth';
import { EmptyState, PageHeader, PageShell } from '@/lib/ui';
import { weeklyRenewalAuditSettings } from '@/lib/weekly-renewal-audit';
import { listWeeklyMissedSignalReports } from '@/lib/workspace-reviews';
import { WeeklyMissedSignalReports } from '../weekly-missed-signal-reports';

export const metadata = { title: 'Weekly Improvements' };
export const dynamic = 'force-dynamic';

export default async function WeeklyImprovementsPage() {
  await requireOwner();
  const [reports, renewalAudit] = await Promise.all([
    listWeeklyMissedSignalReports(),
    weeklyRenewalAuditSettings(),
  ]);

  return (
    <PageShell size="reading">
      <PageHeader back={{ href: '/settings', label: 'Settings' }} title="Improvements" />
      {renewalAudit && (
        <section aria-labelledby="renewal-audit" className="space-y-2">
          <h2 id="renewal-audit" className="font-semibold">
            Weekly renewal reminder audit
          </h2>
          <p className="text-sm">
            Check saved renewal reminders three days before their due dates, Tuesday through
            Saturday. The report uses saved renewal records and opaque references.
          </p>
          <form action="/api/weekly-renewal-audit" method="post">
            <input type="hidden" name="revision" value={renewalAudit.revision ?? ''} />
            <button
              type="submit"
              name="intent"
              value={renewalAudit.enabled ? 'withdraw' : 'enroll'}
              disabled={!renewalAudit.writes}
              className="rounded-md border px-3 py-2 text-sm"
            >
              {renewalAudit.enabled ? 'Withdraw renewal audit access' : 'Enable renewal audit'}
            </button>
          </form>
        </section>
      )}
      {reports.length > 0 ? (
        <WeeklyMissedSignalReports reports={reports} />
      ) : (
        <EmptyState>No weekly reports are available.</EmptyState>
      )}
    </PageShell>
  );
}
