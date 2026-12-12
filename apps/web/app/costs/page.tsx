import { classifyDailyBudgetHolds, getCostsDashboard } from '@assistant/application/costs';
import { billingCoverageProjection } from '@assistant/application/provider-billing';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  createInstallationStore,
  firestoreBriefingCostPublications,
  getFirestoreMobileCosts,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';
import { COST_BASIS_LABELS, costBasis } from '@assistant/persistence';
import Link from 'next/link';
import { AutoRefresh } from '@/app/auto-refresh';
import { BudgetCapsForm } from '@/app/costs/budget-caps-form';
import { PendingSpendingOverview } from '@/app/costs/pending-spending-overview';
import { BillingCoverageSummary, ProviderBillingCards } from '@/app/costs/provider-billing-cards';
import { DispatchingCostAttempts, UnknownCostAttempts } from '@/app/costs/unknown-cost-attempts';
import { ProactivePublishingCosts } from '@/app/tasks/proactive-publications';
import { requireOwner } from '@/auth';
import { getOwnerEstimatedCostOverview } from '@/lib/estimated-cost-overview';
import { formatDateTime, formatUsd, truncate } from '@/lib/format';
import { getBillingOverview, getDb } from '@/lib/server';
import { cardShellClass, InfoGrid, InfoItem, PageHeader, PageShell } from '@/lib/ui';
import { taskTypeLabel } from '@/lib/views';

export const metadata = { title: 'Costs' };

export const dynamic = 'force-dynamic';

function Bar({ spent, held, limit }: { spent: number; held: number; limit: number }) {
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const spentPct = Math.min(100, (spent / limit) * 100);
  const heldPct = Math.min(100 - spentPct, (held / limit) * 100);
  const color = spentPct >= 100 ? 'bg-red-500' : spentPct >= 80 ? 'bg-amber-500' : 'bg-accent';
  return (
    <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-sunken">
      <div className={`h-full ${color}`} style={{ width: `${spentPct}%` }} />
      <div className="h-full bg-muted/50" style={{ width: `${heldPct}%` }} />
    </div>
  );
}

export default async function CostsPage() {
  await requireOwner();
  const config = loadConfig();
  const firestore = config.PERSISTENCE_DRIVER === 'firestore';
  let dashboard: Awaited<ReturnType<typeof getCostsDashboard>>;
  let publishingCosts: ReturnType<typeof proactivePublishingCostsView> | null = null;
  const missingPublicationKinds: string[] = [];
  if (firestore) {
    const problems = validateAgentPersistenceConfig(config);
    if (problems.length) throw new Error(problems.join('; '));
    const store = createInstallationStore({
      projectId: config.GCP_PROJECT,
      installationId: config.ASSISTANT_WORKSPACE_ID,
      databaseId: config.FIRESTORE_DATABASE_ID,
    });
    try {
      dashboard = await getFirestoreMobileCosts(store, config.FIRESTORE_AGENT_ID);
      const asOf = new Date();
      const [briefings, reminders, pulse] = await Promise.allSettled([
        firestoreBriefingCostPublications(store)(config.FIRESTORE_AGENT_ID, asOf),
        firestoreReminderCostPublications(store, config.FIRESTORE_AGENT_ID, asOf),
        firestorePulseCostPublications(store, config.FIRESTORE_AGENT_ID, asOf),
      ]);
      if (briefings.status === 'rejected') missingPublicationKinds.push('Briefings');
      if (reminders.status === 'rejected') missingPublicationKinds.push('Scheduled reminders');
      if (pulse.status === 'rejected') missingPublicationKinds.push('Pulse and monthly renewals');
      if (
        briefings.status === 'fulfilled' ||
        reminders.status === 'fulfilled' ||
        pulse.status === 'fulfilled'
      ) {
        try {
          publishingCosts = proactivePublishingCostsView(
            pulse.status === 'fulfilled' ? pulse.value.claims : [],
            [
              ...(briefings.status === 'fulfilled' ? briefings.value : []),
              ...(reminders.status === 'fulfilled' ? reminders.value : []),
              ...(pulse.status === 'fulfilled' ? pulse.value.publications : []),
            ],
          );
        } catch {
          publishingCosts = null;
        }
      }
    } finally {
      await store.db.terminate();
    }
  } else {
    dashboard = await getCostsDashboard(getDb());
  }
  const {
    timezone: tz,
    totals,
    bySource,
    byModelEvidence,
    topTasks,
    held,
    recent,
    parkedTasks: parked,
    taskDefaultLimit,
  } = dashboard;
  const dailyBudgetHolds = classifyDailyBudgetHolds(totals);
  const [billing, estimatedCostOverview] = await Promise.all([
    getBillingOverview(),
    getOwnerEstimatedCostOverview(),
  ]);
  const billingCoverage = billingCoverageProjection(billing, dashboard.byEvidence);

  return (
    <PageShell size="reading">
      <AutoRefresh />
      <PageHeader
        back={{ href: '/chat', label: 'Chat' }}
        title="Costs"
        intro="Review available provider billing feeds and the assistant usage ledger, with run-rate estimates where available."
      />

      {parked > 0 ? (
        <p className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          {parked} {parked === 1 ? 'task is' : 'tasks are'} paused because a spending limit was
          reached
          {firestore ? (
            '.'
          ) : (
            <>
              {' — '}
              <Link href="/tasks" className="underline">
                see tasks
              </Link>{' '}
              or adjust the limits below.
            </>
          )}
        </p>
      ) : null}

      {dailyBudgetHolds === 'above_threshold' ? (
        <p className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          Pending cost estimates reserve more than 25% of today’s spending limit.
        </p>
      ) : null}

      <BillingCoverageSummary coverage={billingCoverage} />
      <ProviderBillingCards reports={billing} ownerTimeZone={tz} />

      {/* Burn vs caps */}
      <section className="mt-8 grid gap-4 sm:grid-cols-2">
        {(
          [
            {
              label: 'This month',
              spent: totals.monthlySpentUsd,
              limit: totals.monthlyLimitUsd,
              held: totals.monthlyHeldUsd,
            },
            {
              label: 'Today',
              spent: totals.dailySpentUsd,
              limit: totals.dailyLimitUsd,
              held: totals.dailyHeldUsd,
            },
          ] as const
        ).map((p) => (
          <div key={p.label} className={`${cardShellClass} p-4`}>
            <div className="flex items-baseline justify-between gap-3">
              <p className="text-sm font-semibold text-strong">{p.label}</p>
              <p className="font-display text-2xl font-semibold tracking-[-0.04em] tabular-nums">
                {formatUsd(p.spent.toFixed(4))}
              </p>
            </div>
            <Bar spent={p.spent} held={p.held ?? 0} limit={p.limit} />
            <InfoGrid className="mt-3">
              <InfoItem label="Limit">
                {Number.isFinite(p.limit) ? formatUsd(p.limit.toFixed(2)) : 'No cap'}
              </InfoItem>
              <InfoItem label="Budget holds">
                {p.held === undefined ? 'Unavailable' : formatUsd(p.held.toFixed(4))}
              </InfoItem>
            </InfoGrid>
          </div>
        ))}
      </section>

      <PendingSpendingOverview overview={estimatedCostOverview} />

      {firestore ? (
        <ProactivePublishingCosts
          publishingCosts={publishingCosts}
          missingKinds={missingPublicationKinds}
        />
      ) : null}

      {/* Cap editing */}
      <section className="mt-6">
        <h2 className="mb-2 text-lg font-semibold">Assistant spending limits</h2>
        <p className="mb-3 text-sm text-muted">
          These limits pause assistant work using its usage ledger. They do not change Google Cloud
          billing budgets or stop hosting, storage and other cloud charges.
        </p>
        <BudgetCapsForm
          initial={{
            task_default: taskDefaultLimit ?? '',
            daily: Number.isFinite(totals.dailyLimitUsd) ? String(totals.dailyLimitUsd) : '',
            monthly: Number.isFinite(totals.monthlyLimitUsd) ? String(totals.monthlyLimitUsd) : '',
          }}
        />
      </section>

      <details className="mt-8 rounded-2xl bg-sunken/55">
        <summary className="disclosure flex items-center gap-2 cursor-pointer px-5 py-4 text-sm font-medium">
          Detailed usage
        </summary>
        <div className="border-t border-edge px-5 pb-5">
          {held.length > 0 ? (
            <section className="mt-5">
              <h2 className="text-sm font-medium">Budget holds</h2>
              <p className="mt-1 text-xs text-muted">
                Estimated reservations for assistant work, not confirmed provider charges.
              </p>
              <div className="mt-3 flex flex-col gap-2">
                {held.map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between gap-3 rounded-xl bg-raised px-3 py-2 text-sm"
                  >
                    <span className="min-w-0 truncate">
                      {r.source} — {r.description || 'No description'}
                    </span>
                    <span className="shrink-0 text-xs text-muted">
                      {formatUsd(r.estimatedUsd)} estimated
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {totals.heldUsd > 0 ? (
            <p className="mt-5 text-sm text-muted">
              {formatUsd(totals.heldUsd.toFixed(4))} in unresolved estimates across all periods.
            </p>
          ) : null}
          <DispatchingCostAttempts summary={dashboard.dispatchingAttempts} />
          <UnknownCostAttempts summary={dashboard.unknownAttempts} />

          <section className="mt-5 grid gap-6 sm:grid-cols-2">
            <div>
              <h2 className="text-sm font-medium">By source this month</h2>
              <table className="mt-3 w-full text-sm">
                <tbody>
                  {bySource.map((row) => (
                    <tr key={row.source} className="border-t border-edge/60">
                      <td className="py-1.5">{row.source}</td>
                      <td className="py-1.5 text-right text-xs text-muted">{row.count}×</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatUsd(String(row.usd ?? '0'))}
                      </td>
                    </tr>
                  ))}
                  {bySource.length === 0 ? (
                    <tr>
                      <td className="py-1.5 text-muted">No spending yet this month</td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div>
              <h2 className="text-sm font-medium">By model evidence this month</h2>
              <p className="mt-1 text-xs text-muted">
                Recorded model cost events in USD. Provider values are connection or route labels;
                retries may appear as separate events.
              </p>
              <table className="mt-3 w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th scope="col" className="py-1.5 font-normal">
                      Provider connection
                    </th>
                    <th scope="col" className="py-1.5 font-normal">
                      Model
                    </th>
                    <th scope="col" className="py-1.5 font-normal">
                      Cost basis
                    </th>
                    <th scope="col" className="py-1.5 text-right font-normal">
                      Events
                    </th>
                    <th scope="col" className="py-1.5 text-right font-normal">
                      USD
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {byModelEvidence.map((row) => (
                    <tr
                      key={JSON.stringify([row.provider, row.model, row.basis])}
                      className="border-t border-edge/60"
                    >
                      <td className="max-w-0 truncate py-1.5">
                        {row.provider ?? 'Unknown connection'}
                      </td>
                      <td className="max-w-0 truncate py-1.5">{row.model ?? 'Unknown model'}</td>
                      <td className="py-1.5">{COST_BASIS_LABELS[row.basis]}</td>
                      <td className="py-1.5 text-right text-xs text-muted">{row.count}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatUsd(row.usd)}</td>
                    </tr>
                  ))}
                  {byModelEvidence.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-1.5 text-muted">
                        No model cost events recorded this month
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </section>

          <section className="mt-6">
            <h2 className="text-sm font-medium">Most expensive tasks this month</h2>
            <div className="mt-3 flex flex-col gap-2">
              {topTasks.map((row) => {
                const content = (
                  <>
                    <span className="min-w-0 truncate">
                      <span className="text-xs text-muted">[{taskTypeLabel(row.type)}]</span>{' '}
                      {truncate(row.progress || row.taskId || '', 80)}
                    </span>
                    <span className="shrink-0">{formatUsd(String(row.usd ?? '0'))}</span>
                  </>
                );
                return firestore ? (
                  <div
                    key={row.taskId}
                    className="flex items-center justify-between gap-3 rounded-xl bg-raised px-3 py-2 text-sm"
                  >
                    {content}
                  </div>
                ) : (
                  <Link
                    key={row.taskId}
                    href={`/tasks/${row.taskId}`}
                    className="flex items-center justify-between gap-3 rounded-xl bg-raised px-3 py-2 text-sm motion-safe:transition-colors hover:bg-sunken/30"
                  >
                    {content}
                  </Link>
                );
              })}
              {topTasks.length === 0 ? (
                <p className="text-sm text-muted">No task spending yet this month</p>
              ) : null}
            </div>
          </section>

          <section className="mt-6 overscroll-x-contain overflow-x-auto">
            <h2 className="text-sm font-medium">Recent ledger entries</h2>
            <table className="mt-3 w-full text-sm">
              <tbody>
                {recent.map((e) => (
                  <tr key={e.id} className="border-t border-edge/60">
                    <td className="py-1.5 text-xs text-muted whitespace-nowrap">
                      {formatDateTime(e.createdAt, tz)}
                    </td>
                    <td className="px-2 py-1.5">
                      {e.source}
                      <span className="block text-xs text-muted">
                        {COST_BASIS_LABELS[costBasis(e.evidence)]}
                      </span>
                    </td>
                    <td className="max-w-0 truncate px-2 py-1.5 text-xs text-muted">
                      {e.description}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{formatUsd(e.usd)}</td>
                  </tr>
                ))}
                {recent.length === 0 ? (
                  <tr>
                    <td className="py-1.5 text-muted">No charges yet</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </section>
        </div>
      </details>
    </PageShell>
  );
}
