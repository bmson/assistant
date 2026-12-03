import { requireOwner } from '@/auth';
import { EmptyState, PageHeader, PageShell } from '@/lib/ui';
import { listWeeklyMissedSignalReports } from '@/lib/workspace-reviews';
import { WeeklyMissedSignalReports } from '../weekly-missed-signal-reports';

export const metadata = { title: 'Weekly Improvements' };
export const dynamic = 'force-dynamic';

export default async function WeeklyImprovementsPage() {
  await requireOwner();
  const reports = await listWeeklyMissedSignalReports();

  return (
    <PageShell size="reading">
      <PageHeader back={{ href: '/settings', label: 'Settings' }} title="Improvements" />
      {reports.length > 0 ? (
        <WeeklyMissedSignalReports reports={reports} />
      ) : (
        <EmptyState>No weekly reports are available.</EmptyState>
      )}
    </PageShell>
  );
}
