import { type ActivityFilter, terminalTaskStatuses } from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import {
  CalendarClock,
  CircleCheck,
  CircleX,
  Clock3,
  Hand,
  ListChecks,
  Loader2,
} from 'lucide-react';
import Link from 'next/link';
import { AutoRefresh } from '@/app/auto-refresh';
import { requireOwner } from '@/auth';
import { formatUsd, relativeTime, stripMarkdown, truncate } from '@/lib/format';
import { getEmailObligationRepository } from '@/lib/server';
import {
  getActivityEveningCandidates,
  getActivityLeaveByCandidates,
  getActivityMorningStackCandidates,
  getActivityPlanReviewDismissals,
  getActivityProactivePublications,
  getActivityPulseCandidates,
  getActivityPulseCardRatings,
  getActivityPulsePhoneHolds,
  getActivityReminderPhoneOutcomes,
  getActivityWatchTelemetry,
  listTaskActivity,
} from '@/lib/task-activity';
import {
  btn,
  cardShellClass,
  cardTitleClass,
  EmptyState,
  MetaLine,
  PageHeader,
  PageShell,
  segmentedControlClass,
  segmentedItemActiveClass,
  segmentedItemClass,
} from '@/lib/ui';
import { SubmitButton } from '@/lib/ui-client';
import { displayTaskStatus, StatusChip, taskTypeLabel, trustLabel } from '@/lib/views';
import { archiveTask, restoreTask } from './actions';
import { PrivateFinancialActivity } from './private-financial-activity';
import { ProactivePublishingCosts } from './proactive-publications';
import { SecurityNoticeReview } from './security-notice-review';
import { SpendingActivityReview } from './spending-activity-review';
import { WatchActivity } from './watch-activity';

export const metadata = { title: 'Activity' };

export const dynamic = 'force-dynamic';

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'needs-you', label: 'Needs you' },
  { value: 'working', label: 'Working' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'completed', label: 'Completed' },
] as const;

function calendarDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}

function dayHeading(date: Date, now: Date): string {
  if (calendarDay(date) === calendarDay(now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (calendarDay(date) === calendarDay(yesterday)) return 'Yesterday';
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  }).format(date);
}

function SettledPushOutcomeSummary({
  acknowledged,
  skipped,
  failed,
  unknown,
}: {
  acknowledged: number;
  skipped: number;
  failed: number;
  unknown: number;
}) {
  return (
    <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
      <div className="flex justify-between gap-3">
        <dt>Acknowledged by Apple Push</dt>
        <dd className="tabular-nums">{acknowledged}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt>Skipped at send time</dt>
        <dd className="tabular-nums">{skipped}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt>Failed at send time</dt>
        <dd className="tabular-nums">{failed}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt>Unknown push outcome</dt>
        <dd className="tabular-nums">{unknown}</dd>
      </div>
    </dl>
  );
}

const taskIcon = {
  pending: Clock3,
  running: Loader2,
  waiting_approval: Hand,
  waiting_budget: Hand,
  waiting_estimated_cost: Hand,
  needs_attention: Hand,
  sleeping: CalendarClock,
  waiting_event: CalendarClock,
  done: CircleCheck,
  failed: CircleX,
  cancelled: CircleX,
} as const;

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{
    view?: string;
    filter?: string;
  }>;
}) {
  await requireOwner();
  const { view, filter: rawFilter } = await searchParams;
  const archived = view === 'archived';
  const filter = FILTERS.some((item) => item.value === rawFilter)
    ? (rawFilter as ActivityFilter)
    : 'all';
  const now = new Date();
  const showPulseActivity = !archived && filter === 'all';
  const showFirestoreActivity =
    showPulseActivity && loadConfig().PERSISTENCE_DRIVER === 'firestore';
  const [
    { items: rows, archivedCount },
    planReview,
    proactivePublications,
    scheduledCandidates,
    leaveByCandidates,
    morningCandidates,
    eveningCandidates,
    pulsePhoneHolds,
    reminderPhoneOutcomes,
    pulseCardRatings,
    watchActivity,
  ] = await Promise.all([
    listTaskActivity({ archived, filter }),
    showPulseActivity ? getActivityPlanReviewDismissals(now) : null,
    showPulseActivity ? getActivityProactivePublications(now) : null,
    showPulseActivity ? getActivityPulseCandidates(now) : null,
    showFirestoreActivity ? getActivityLeaveByCandidates(now) : [],
    showPulseActivity ? getActivityMorningStackCandidates(now) : null,
    showPulseActivity ? getActivityEveningCandidates(now) : null,
    showPulseActivity ? getActivityPulsePhoneHolds(now) : null,
    showPulseActivity ? getActivityReminderPhoneOutcomes(now) : null,
    showPulseActivity ? getActivityPulseCardRatings(now) : null,
    showFirestoreActivity ? getActivityWatchTelemetry(now) : null,
  ]);
  const pulseDeliveries = proactivePublications?.deliveries ?? null;
  const pulseCandidates =
    scheduledCandidates || leaveByCandidates?.length
      ? [...(scheduledCandidates ?? []), ...(leaveByCandidates ?? [])]
      : null;
  const closureCandidates = proactivePublications?.commitmentClosureCandidates;
  const catchUpCandidates = proactivePublications?.catchUpCandidates;
  const weeklyRenewalCandidates = proactivePublications?.weeklyRenewalCandidates;
  const weekdayRenewalCandidates = proactivePublications?.weekdayRenewalCandidates;
  const monthlyRenewalCandidates = proactivePublications?.monthlyRenewalCandidates;
  const weeklyBirthdayShippingCandidates = proactivePublications?.weeklyBirthdayShippingCandidates;
  const weeklyHolidayShippingCandidates = proactivePublications?.weeklyHolidayShippingCandidates;
  const weeklyVehicleCandidates = proactivePublications?.weeklyVehicleCandidates;
  const weeklyOnCallCandidates = proactivePublications?.weeklyOnCallCandidates;
  const weeklyConflictCandidates = proactivePublications?.weeklyConflictCandidates;
  const weeklySchoolCandidates = proactivePublications?.weeklySchoolCandidates;
  const calendarReconnectCandidates = proactivePublications?.calendarReconnectCandidates;
  const weeklyReconnectCandidates = proactivePublications?.weeklyReconnectCandidates;
  const pulsePhoneOutcomes = proactivePublications?.pulsePhoneOutcomes ?? null;
  const morningStackCandidates = morningCandidates?.filter((row) => 'capacityHeld' in row) ?? null;
  const morningProposals = morningCandidates?.filter((row) => !('capacityHeld' in row));
  const morningSuggestionFeedback = proactivePublications?.morningSuggestionFeedback?.filter(
    ({ saved }) => saved > 0,
  );
  const morningPhoneOutcomes = proactivePublications?.morningPhoneOutcomes ?? null;
  const reviewOwnerId =
    !archived && (filter === 'all' || filter === 'needs-you')
      ? (await getEmailObligationRepository().mailbox()).agentId
      : null;
  const groups = [...new Set(rows.map((task) => calendarDay(task.updatedAt)))].map((day) => ({
    day,
    label: dayHeading(
      (rows.find((task) => calendarDay(task.updatedAt) === day) as (typeof rows)[number]).updatedAt,
      now,
    ),
    items: rows.filter((task) => calendarDay(task.updatedAt) === day),
  }));

  return (
    <PageShell size="reading">
      {archived ? null : <AutoRefresh />}
      <PageHeader
        back={archived ? { href: '/tasks', label: 'Activity' } : { href: '/chat', label: 'Chat' }}
        title={archived ? 'Archived activity' : 'Activity'}
        intro={
          archived
            ? 'Hidden work stays available with its decisions and evidence intact.'
            : 'A chronological record of what the assistant did, what it is doing, and where it needs you.'
        }
        actions={
          archived ? (
            <Link href="/tasks" className={btn.outline}>
              Current activity
            </Link>
          ) : archivedCount > 0 ? (
            <Link href="/tasks?view=archived" className={btn.outline}>
              Archived ({archivedCount})
            </Link>
          ) : null
        }
      />

      {!archived ? (
        <nav aria-label="Filter activity" className={`${segmentedControlClass} mt-6`}>
          {FILTERS.map((item) => {
            const active = filter === item.value;
            return (
              <Link
                key={item.value}
                href={item.value === 'all' ? '/tasks' : `/tasks?filter=${item.value}`}
                aria-current={active ? 'page' : undefined}
                className={active ? segmentedItemActiveClass : segmentedItemClass}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
      ) : null}

      {reviewOwnerId ? <SecurityNoticeReview key={reviewOwnerId} ownerId={reviewOwnerId} /> : null}

      {showFirestoreActivity ? <PrivateFinancialActivity asOf={now} /> : null}

      {showPulseActivity ? (
        <section aria-labelledby="pulse-deliveries" className={`${cardShellClass} mt-6 p-4`}>
          <h2 id="pulse-deliveries" className="text-base font-semibold text-strong">
            Proactive in-app deliveries
          </h2>
          {pulseDeliveries === null ? (
            <p className="mt-1 text-sm text-muted">Pulse delivery counts are unavailable.</p>
          ) : (
            <>
              <p className="mt-1 text-sm text-muted">
                {pulseDeliveries.delivered + pulseDeliveries.recordOnly} recorded proactive
                occurrences in the last 24 hours.
              </p>
              <p className="mt-1 text-sm text-muted">
                {`${pulseDeliveries.delivered} ${pulseDeliveries.delivered === 1 ? 'saved Chat delivery' : 'saved Chat deliveries'} in the last 24 hours.`}
              </p>
              {proactivePublications?.scheduledCoverageUnavailable ? (
                <p className="mt-1 text-sm text-muted">
                  Some scheduled publication counts are unavailable.
                </p>
              ) : null}
              {pulseDeliveries.recordOnly > 0 ? (
                <p className="mt-1 text-sm text-muted">
                  {pulseDeliveries.recordOnly} additional{' '}
                  {pulseDeliveries.recordOnly === 1 ? 'record' : 'records'} without a verified Chat
                  notice.
                </p>
              ) : null}
              <p className="mt-1 text-sm text-muted">
                A saved Chat publication verifies both production and in-app delivery. Whole
                briefings and individual cards have separate kinds. Record-only claims lack a
                verified Chat notice.
              </p>
              {pulseDeliveries.byKind.length > 0 ? (
                <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
                  {pulseDeliveries.byKind.map(({ label, delivered, recordOnly }) => (
                    <li key={label}>
                      {label} · {delivered} delivered
                      {recordOnly > 0 ? ` · ${recordOnly} record-only` : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
          <section aria-labelledby="pulse-candidates" className="mt-4 border-t border-edge pt-4">
            <h3 id="pulse-candidates" className="font-semibold text-strong">
              Pulse candidates
            </h3>
            {showFirestoreActivity && !leaveByCandidates ? (
              <p className="mt-1 text-sm text-muted">Leave-by candidate counts are unavailable.</p>
            ) : null}
            {pulseCandidates && !scheduledCandidates ? (
              <p className="mt-1 text-sm text-muted">
                Scheduled Pulse candidate counts are unavailable.
              </p>
            ) : null}
            {pulseCandidates ? (
              <>
                <p className="mt-1 text-sm text-muted">
                  Each candidate is counted once across checks in the last 24 hours. A saved card
                  takes precedence over earlier holds. Unresolved means the check did not record a
                  final decision.
                </p>
                {pulseCandidates.length ? (
                  <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
                    {pulseCandidates.map(({ label, produced, held, invalid, unresolved }) => (
                      <li key={label}>
                        {label} · {produced} produced
                        {invalid > 0 ? <span> · {invalid} invalid</span> : null}
                        {unresolved > 0 ? <span> · {unresolved} unresolved</span> : null}
                        {held.map(({ label: reason, count }) => (
                          <span key={reason}>
                            {' '}
                            · {count} held ({reason})
                          </span>
                        ))}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-sm text-muted">
                    {leaveByCandidates
                      ? 'No candidate observations recorded.'
                      : 'No scheduled Pulse observations recorded.'}
                  </p>
                )}
              </>
            ) : (
              <p className="mt-1 text-sm text-muted">Pulse candidate counts are unavailable.</p>
            )}
          </section>
          <section
            aria-labelledby="morning-stack-candidates"
            className="mt-4 border-t border-edge pt-4"
          >
            <h3 id="morning-stack-candidates" className="font-semibold text-strong">
              Morning Stack candidates
            </h3>
            {morningStackCandidates === null ? (
              <p className="mt-1 text-sm text-muted">
                Morning Stack candidate counts are unavailable.
              </p>
            ) : morningStackCandidates.length ? (
              <>
                <p className="mt-1 text-sm text-muted">
                  Candidates from briefings checked in the last 24 hours.
                </p>
                <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
                  {morningStackCandidates.map(
                    ({
                      label,
                      produced,
                      capacityHeld,
                      scoreHeld,
                      authorityHeld,
                      birthdayLimitHeld,
                      priorReceiptHeld,
                      publicationHeld,
                    }) => (
                      <li key={label}>
                        {label} · {produced} produced
                        {priorReceiptHeld ? ` · ${priorReceiptHeld} held (prior receipt)` : null}
                        {birthdayLimitHeld
                          ? ` · ${birthdayLimitHeld} held (birthday limit of 6)`
                          : null}
                        {capacityHeld ? ` · ${capacityHeld} held (briefing limit)` : null}
                        {scoreHeld ? ` · ${scoreHeld} held (ranking score)` : null}
                        {publicationHeld
                          ? ` · ${publicationHeld} no longer eligible at publication`
                          : null}
                        {authorityHeld
                          ? ` · ${authorityHeld} held (source authority could not be verified before saving)`
                          : null}
                      </li>
                    ),
                  )}
                </ul>
              </>
            ) : (
              <p className="mt-1 text-sm text-muted">No Morning Stack candidates observed.</p>
            )}
          </section>
          {morningProposals?.length ? (
            <section
              aria-labelledby="morning-suggestion-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="morning-suggestion-candidates" className="font-semibold text-strong">
                Morning Briefing suggestion candidates
              </h3>
              <p className="mt-1 text-sm text-muted">
                Suggestions checked in the last 24 hours. These are separate from ranked cards.
              </p>
              <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
                {morningProposals.map(({ label, produced, publicationHeld }) => (
                  <li key={label}>
                    {label} · {produced} produced
                    {publicationHeld
                      ? ` · ${publicationHeld} no longer eligible at publication`
                      : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {showFirestoreActivity && morningSuggestionFeedback?.length ? (
            <section
              aria-labelledby="morning-suggestion-feedback"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="morning-suggestion-feedback" className="font-semibold text-strong">
                Morning Briefing suggestion feedback
              </h3>
              <p className="mt-1 text-sm text-muted">
                Suggestions saved in Morning Briefings in the last 24 hours. Only your latest rating
                counts. Dismissing a suggestion leaves its rating unchanged.
              </p>
              <ul className="mt-3 grid gap-3 text-sm text-strong sm:grid-cols-2">
                {morningSuggestionFeedback.map(
                  ({ label, saved, dismissed, unknown, useful, notUseful, voteUnknown }) => (
                    <li key={label}>
                      <p className="font-medium">{label}</p>
                      <p>
                        {saved} saved · {dismissed} dismissed
                        {unknown > 0 ? ` · ${unknown} with unverified dismissal status` : null}
                      </p>
                      <p>
                        {useful} useful · {notUseful} not useful
                        {voteUnknown > 0 ? ` · ${voteUnknown} with unverified ratings` : null}
                      </p>
                    </li>
                  ),
                )}
              </ul>
            </section>
          ) : null}
          <section aria-labelledby="evening-candidates" className="mt-4 border-t border-edge pt-4">
            <h3 id="evening-candidates" className="font-semibold text-strong">
              Evening Look-ahead candidates
            </h3>
            {eveningCandidates === null ? (
              <p className="mt-1 text-sm text-muted">Evening candidate counts are unavailable.</p>
            ) : eveningCandidates.length ? (
              <ul className="mt-3 grid gap-1 text-sm text-strong sm:grid-cols-2">
                {eveningCandidates.map(
                  ({ label, produced, sectionLimitHeld, sourceChangedHeld }) => (
                    <li key={label}>
                      {label} · {produced} produced
                      {sectionLimitHeld ? ` · ${sectionLimitHeld} held (section limit)` : null}
                      {sourceChangedHeld
                        ? ` · ${sourceChangedHeld} held (source changed before saving)`
                        : null}
                    </li>
                  ),
                )}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-muted">
                No verified Evening candidates in the last 24 hours.
              </p>
            )}
          </section>
          {showFirestoreActivity && catchUpCandidates ? (
            <section
              aria-labelledby="catch-up-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="catch-up-candidates" className="font-semibold text-strong">
                Verified catch-up candidates
              </h3>
              <p className="mt-1 text-sm text-strong">
                {catchUpCandidates.candidates} candidates · {catchUpCandidates.saved} saved in
                catch-up digests in the last 24 hours
                {catchUpCandidates.alreadyReported
                  ? ` · ${catchUpCandidates.alreadyReported} held (already reported)`
                  : null}
                {catchUpCandidates.calendarOverlap
                  ? ` · ${catchUpCandidates.calendarOverlap} held (matching Calendar change)`
                  : null}
                {catchUpCandidates.sameMailThread
                  ? ` · ${catchUpCandidates.sameMailThread} held (same mail thread)`
                  : null}
                {catchUpCandidates.digestLimit
                  ? ` · ${catchUpCandidates.digestLimit} held (digest limit)`
                  : null}
              </p>
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="closure-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="closure-candidates" className="font-semibold text-strong">
                Completed email follow-up candidates
              </h3>
              {closureCandidates?.produced != null ? (
                <p className="mt-1 text-sm text-strong">
                  {closureCandidates.produced} reply groups produced · {closureCandidates.held} held
                  (kind turned off)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No complete follow-up candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-renewal-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-renewal-candidates" className="font-semibold text-strong">
                Weekly Review renewal candidates
              </h3>
              {weeklyRenewalCandidates ? (
                <p className="mt-1 text-sm text-strong">
                  {weeklyRenewalCandidates.produced} produced ·{' '}
                  {weeklyRenewalCandidates.capacityHeld} held (review capacity)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified Weekly Review renewal candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekday-renewal-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekday-renewal-candidates" className="font-semibold text-strong">
                Weekday T−3 renewal candidates
              </h3>
              {weekdayRenewalCandidates ? (
                <p className="mt-1 text-sm text-strong">
                  {weekdayRenewalCandidates.produced} produced ·{' '}
                  {weekdayRenewalCandidates.produced - weekdayRenewalCandidates.capacityHeld} saved
                  · {weekdayRenewalCandidates.capacityHeld} held (section limit)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified weekday T−3 renewal candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-birthday-shipping-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-birthday-shipping-candidates" className="font-semibold text-strong">
                Weekly birthday shipping candidates
              </h3>
              {weeklyBirthdayShippingCandidates ? (
                <p className="mt-1 text-sm text-strong">
                  {weeklyBirthdayShippingCandidates.produced} produced ·{' '}
                  {weeklyBirthdayShippingCandidates.capacityHeld} held (section limit)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified weekly birthday shipping candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity && weeklyHolidayShippingCandidates ? (
            <section
              aria-labelledby="weekly-holiday-shipping-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-holiday-shipping-candidates" className="font-semibold text-strong">
                Weekly holiday shipping
              </h3>
              <p className="mt-1 text-sm text-strong">
                {weeklyHolidayShippingCandidates.produced} eligible ·{' '}
                {weeklyHolidayShippingCandidates.produced -
                  weeklyHolidayShippingCandidates.capacityHeld}{' '}
                saved · {weeklyHolidayShippingCandidates.capacityHeld} held
              </p>
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-on-call-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-on-call-candidates" className="font-semibold text-strong">
                Weekly on-call shifts
              </h3>
              {weeklyOnCallCandidates ? (
                <p className="mt-1 text-sm text-strong">
                  {weeklyOnCallCandidates.produced} eligible ·{' '}
                  {weeklyOnCallCandidates.produced - weeklyOnCallCandidates.capacityHeld} saved ·{' '}
                  {weeklyOnCallCandidates.capacityHeld} held (shared weekly limit)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified on-call shift counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-conflict-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-conflict-candidates" className="font-semibold text-strong">
                Weekly calendar conflicts
              </h3>
              {weeklyConflictCandidates ? (
                <p className="mt-1 text-sm text-strong">
                  {weeklyConflictCandidates.produced} eligible ·{' '}
                  {weeklyConflictCandidates.produced - weeklyConflictCandidates.capacityHeld} saved
                  · {weeklyConflictCandidates.capacityHeld} held (shared weekly limit)
                </p>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified weekly calendar conflict counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity && weeklyVehicleCandidates ? (
            <section
              aria-labelledby="weekly-vehicle-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-vehicle-candidates" className="font-semibold text-strong">
                Weekly vehicle maintenance
              </h3>
              <p className="mt-1 text-sm text-strong">
                {weeklyVehicleCandidates.produced} eligible ·{' '}
                {weeklyVehicleCandidates.produced - weeklyVehicleCandidates.capacityHeld} saved ·{' '}
                {weeklyVehicleCandidates.capacityHeld} held (shared weekly limit)
              </p>
            </section>
          ) : null}
          {showFirestoreActivity && calendarReconnectCandidates ? (
            <section
              aria-labelledby="calendar-reconnect-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="calendar-reconnect-candidates" className="font-semibold text-strong">
                Calendar reconnect notices
              </h3>
              <p className="mt-1 text-sm text-strong">
                {calendarReconnectCandidates.produced} connections checked ·{' '}
                {calendarReconnectCandidates.saved} saved · {calendarReconnectCandidates.duplicate}{' '}
                held (duplicate notice) · {calendarReconnectCandidates.changed} held (connection
                changed)
              </p>
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-reconnect-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-reconnect-candidates" className="font-semibold text-strong">
                Weekly Reconnect candidates
              </h3>
              {weeklyReconnectCandidates ? (
                <>
                  <p className="mt-1 text-sm text-strong">
                    {weeklyReconnectCandidates.produced} produced ·{' '}
                    {weeklyReconnectCandidates.saved} saved ·{' '}
                    {weeklyReconnectCandidates.capacityHeld} held (three-person limit)
                  </p>
                  {weeklyReconnectCandidates.saved > 0 ? (
                    <p className="mt-1 text-sm text-muted">
                      {weeklyReconnectCandidates.suggestionModelCostMicros === 0
                        ? '$0.00 in model costs for creating this saved batch. Earlier processing is separate.'
                        : 'Model cost for creating this saved batch is unavailable.'}
                    </p>
                  ) : null}
                  {weeklyReconnectCandidates.saved > 0 ? (
                    <p className="mt-1 text-sm text-muted">
                      {weeklyReconnectCandidates.feedback
                        ? `Explicit feedback · ${weeklyReconnectCandidates.feedback.rated} rated · ${weeklyReconnectCandidates.feedback.useful} useful · ${weeklyReconnectCandidates.feedback.dismissed} dismissed this week`
                        : 'Suggestion feedback is unavailable.'}
                    </p>
                  ) : null}
                  {weeklyReconnectCandidates.dispositions ? (
                    <p className="mt-1 text-sm text-muted">
                      Latest saved decisions · {weeklyReconnectCandidates.dispositions.accepted}{' '}
                      accepted · {weeklyReconnectCandidates.dispositions.snoozed} snoozed ·{' '}
                      {weeklyReconnectCandidates.dispositions.never} marked Never
                    </p>
                  ) : (
                    <p className="mt-1 text-sm text-muted">
                      Saved decision counts are unavailable.
                    </p>
                  )}
                </>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified Weekly Reconnect candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="weekly-school-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="weekly-school-candidates" className="font-semibold text-strong">
                Weekly Review school candidates
              </h3>
              {(
                [
                  ['school-day-change', 'School closures'],
                  ['break-coverage', 'School break care gaps'],
                ] as const
              ).map(([kind, label]) => {
                const counts = weeklySchoolCandidates?.[kind];
                return (
                  <p key={kind} className="mt-1 text-sm text-muted">
                    {label}
                    {' · '}
                    {counts
                      ? `${counts.produced} produced · ${counts.produced - counts.capacityHeld} saved · ${counts.capacityHeld} held (shared weekly limit)`
                      : 'No verified counts in the last 24 hours.'}
                  </p>
                );
              })}
            </section>
          ) : null}
          {showFirestoreActivity ? (
            <section
              aria-labelledby="monthly-renewal-candidates"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="monthly-renewal-candidates" className="font-semibold text-strong">
                Monthly renewal digest candidates
              </h3>
              {monthlyRenewalCandidates ? (
                <>
                  <p className="mt-1 text-sm text-strong">
                    {monthlyRenewalCandidates.produced} produced · {monthlyRenewalCandidates.saved}{' '}
                    saved · {monthlyRenewalCandidates.produced - monthlyRenewalCandidates.saved}{' '}
                    held
                    {monthlyRenewalCandidates.held.sourceChanged
                      ? ` · ${monthlyRenewalCandidates.held.sourceChanged} source changed`
                      : null}
                    {monthlyRenewalCandidates.held.permission
                      ? ` · ${monthlyRenewalCandidates.held.permission} permission ended`
                      : null}
                    {monthlyRenewalCandidates.held.dailyCap
                      ? ` · ${monthlyRenewalCandidates.held.dailyCap} at the daily notice limit`
                      : null}
                    {monthlyRenewalCandidates.held.minGap
                      ? ` · ${monthlyRenewalCandidates.held.minGap} within the minimum time between notices`
                      : null}
                  </p>
                  <p className="mt-1 text-sm text-muted">
                    Previously reported ·{' '}
                    {monthlyRenewalCandidates.previouslyReported == null
                      ? 'Unavailable'
                      : `${monthlyRenewalCandidates.previouslyReported} (counted separately)`}
                  </p>
                </>
              ) : (
                <p className="mt-1 text-sm text-muted">
                  No verified monthly renewal candidate counts in the last 24 hours.
                </p>
              )}
            </section>
          ) : null}
          <section aria-labelledby="pulse-phone-holds" className="mt-4 border-t border-edge pt-4">
            <h3 id="pulse-phone-holds" className="font-semibold text-strong">
              Phone alerts held
            </h3>
            {pulsePhoneHolds ? (
              <>
                <p className="mt-1 text-sm text-muted">
                  {pulsePhoneHolds.total} recorded {pulsePhoneHolds.total === 1 ? 'hold' : 'holds'}{' '}
                  in the last 24 hours.
                </p>
                {pulsePhoneHolds.byKind.map(({ label, reasons }) => (
                  <div key={label} className="mt-3 text-sm text-strong">
                    <h4 className="font-medium">{label}</h4>
                    <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                      {reasons.map(({ label: reason, count }) => (
                        <div key={reason} className="flex justify-between gap-3">
                          <dt>{reason}</dt>
                          <dd className="tabular-nums">{count}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ))}
                <p className="mt-3 text-sm text-muted">
                  A held phone alert can still have an in-app delivery. Older or unmatched records
                  may lack a verified source.
                </p>
              </>
            ) : (
              <p className="mt-1 text-sm text-muted">Phone alert hold counts are unavailable.</p>
            )}
          </section>
          <section aria-labelledby="pulse-phone-results" className="mt-4 border-t border-edge pt-4">
            <h3 id="pulse-phone-results" className="font-semibold text-strong">
              Pulse push results
            </h3>
            {pulsePhoneOutcomes === null ? (
              <p className="mt-1 text-sm text-muted">Pulse push results are unavailable.</p>
            ) : pulsePhoneOutcomes.length === 0 ? (
              <p className="mt-1 text-sm text-muted">
                No verified Pulse cards or outage alerts with a matching push target were saved in
                the last 24 hours.
              </p>
            ) : (
              <>
                <p className="mt-1 text-sm text-muted">
                  Results count each saved card or outage alert from the last 24 hours once across
                  devices. Apple Push can confirm acceptance. Display on a phone is unverified.
                </p>
                {pulsePhoneOutcomes.map(({ label, ...counts }) => (
                  <div key={label} className="mt-3 text-sm text-strong">
                    <h4 className="font-medium">{label}</h4>
                    <SettledPushOutcomeSummary {...counts} />
                  </div>
                ))}
              </>
            )}
          </section>
          <section
            aria-labelledby="morning-phone-results"
            className="mt-4 border-t border-edge pt-4"
          >
            <h3 id="morning-phone-results" className="font-semibold text-strong">
              Morning Briefing push results
            </h3>
            {morningPhoneOutcomes === null ? (
              <p className="mt-1 text-sm text-muted">
                Morning Briefing push results are unavailable.
              </p>
            ) : morningPhoneOutcomes.saved === 0 ? (
              <p className="mt-1 text-sm text-muted">
                No verified Morning Briefing was saved in the last 24 hours.
              </p>
            ) : (
              <div className="mt-2 text-sm text-strong">
                <SettledPushOutcomeSummary {...morningPhoneOutcomes} />
                <p className="mt-2 text-sm text-muted">
                  Each saved briefing counts once across devices. Apple Push can confirm acceptance.
                  Device display is unverified.
                </p>
              </div>
            )}
          </section>
          <section
            aria-labelledby="reminder-phone-outcomes"
            className="mt-4 border-t border-edge pt-4"
          >
            <h3 id="reminder-phone-outcomes" className="font-semibold text-strong">
              Scheduled reminder push results
            </h3>
            {reminderPhoneOutcomes === null ? (
              <p className="mt-1 text-sm text-muted">Reminder push results are unavailable.</p>
            ) : reminderPhoneOutcomes.saved === 0 ? (
              <p className="mt-1 text-sm text-muted">
                No verified reminders were saved in the last 24 hours.
              </p>
            ) : (
              <>
                <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm text-strong sm:grid-cols-2">
                  <div className="flex justify-between gap-3">
                    <dt>Acknowledged by Apple Push</dt>
                    <dd className="tabular-nums">{reminderPhoneOutcomes.acknowledged}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Skipped at send time during sleep window</dt>
                    <dd className="tabular-nums">{reminderPhoneOutcomes.sleepWindowSkipped}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Other final skips or failures</dt>
                    <dd className="tabular-nums">{reminderPhoneOutcomes.failedOrSkipped}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt>Unknown push result</dt>
                    <dd className="tabular-nums">{reminderPhoneOutcomes.unknown}</dd>
                  </div>
                </dl>
                <p className="mt-2 text-sm text-muted">
                  Each saved reminder from the last 24 hours counts once. Apple Push acknowledgment
                  confirms provider acceptance. Alerts held before push was queued appear in the
                  policy counts and have no push result.
                </p>
              </>
            )}
          </section>
          {pulsePhoneHolds?.unlinked?.length ? (
            <section
              aria-labelledby="unlinked-phone-holds"
              className="mt-4 border-t border-edge pt-4"
            >
              <h3 id="unlinked-phone-holds" className="font-semibold text-strong">
                Policy receipts without a linked moment
              </h3>
              <ul className="mt-1 text-sm text-muted">
                {pulsePhoneHolds.unlinked.map(({ label, count }) => (
                  <li key={label}>
                    {label} · {count}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </section>
      ) : null}
      {showFirestoreActivity ? <WatchActivity totals={watchActivity} /> : null}

      {showPulseActivity ? (
        <section
          aria-labelledby="pulse-card-usefulness"
          className={`${cardShellClass} mt-6 p-4 sm:p-5`}
        >
          <h2 id="pulse-card-usefulness" className="text-lg font-semibold text-strong">
            Proactive card usefulness
          </h2>
          {pulseCardRatings ? (
            <>
              <p className="mt-1 text-sm text-muted">
                Cards delivered in the last 24 hours. Unrated cards are included in eligible
                deliveries. Older cards and publications without a rating control are outside this
                cohort. Dismissals count explicit actions in web Chat. A dismissed card can also
                have a rating.
              </p>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-sm tabular-nums">
                  <thead>
                    <tr>
                      <th scope="col">Card kind</th>
                      <th scope="col">Eligible</th>
                      <th scope="col">Rated</th>
                      <th scope="col">Useful</th>
                      <th scope="col">Not useful</th>
                      <th scope="col">Useful rate</th>
                      <th scope="col">Dismissed in Chat</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pulseCardRatings.map(({ label, eligible, rated, useful, dismissed }) => (
                      <tr key={label}>
                        <th scope="row" className="py-1 font-medium">
                          {label}
                        </th>
                        <td>{eligible}</td>
                        <td>{rated}</td>
                        <td>{useful}</td>
                        <td>{rated - useful}</td>
                        <td>{eligible > 0 ? `${Math.round((useful / eligible) * 100)}%` : '—'}</td>
                        <td>{dismissed === null ? 'Unavailable' : (dismissed ?? 0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p className="mt-1 text-sm text-muted">Proactive card ratings are unavailable.</p>
          )}
        </section>
      ) : null}

      {showPulseActivity ? (
        <section aria-labelledby="plan-review-suggestions" className={`${cardShellClass} mt-6 p-4`}>
          <h2 id="plan-review-suggestions" className="text-base font-semibold text-strong">
            Plan needs review suggestions
          </h2>
          <p className="mt-1 text-sm text-muted">
            {planReview === null
              ? 'Dismissal counts are unavailable.'
              : planReview.eligible === 0
                ? 'Plan changes · No linked suggestions in the last 24 hours.'
                : `Plan changes · ${planReview.dismissed} of ${planReview.eligible} dismissed in the last 24 hours.`}
          </p>
          {planReview?.otherKinds?.map(({ label, eligible, dismissed }) => (
            <p key={label} className="mt-1 text-sm text-muted">
              {eligible
                ? `${label} · ${dismissed} of ${eligible} dismissed`
                : `${label} · No linked suggestions in the last 24 hours.`}
            </p>
          ))}
          {planReview?.scheduledKinds?.map(
            ({ label, eligible, dismissed, useful, notUseful, unverifiedRatings }) => (
              <p key={label} className="mt-1 text-sm text-muted">
                {eligible
                  ? `${label} · ${dismissed} of ${eligible} dismissed · ${useful} useful · ${notUseful} not useful`
                  : `${label} · No linked suggestions in the last 24 hours.`}
                {unverifiedRatings > 0
                  ? ` · ${unverifiedRatings} ${unverifiedRatings === 1 ? 'rating' : 'ratings'} unverified`
                  : null}
              </p>
            ),
          )}
          {planReview?.mailCards ? (
            <div className="mt-3 text-sm">
              <h3 className="font-medium text-strong">{planReview.mailCards.label}</h3>
              <p className="mt-1 text-muted">
                {planReview.mailCards.produced === null
                  ? 'Card creation counts are unavailable.'
                  : `${planReview.mailCards.produced} created in Cards`}{' '}
                · {planReview.mailCards.eligible} verified Chat{' '}
                {planReview.mailCards.eligible === 1 ? 'notice' : 'notices'} ·{' '}
                {planReview.mailCards.dismissed} dismissed
              </p>
              <p className="mt-1 text-muted">
                {planReview.mailCards.useful} useful · {planReview.mailCards.notUseful} not useful
                {planReview.mailCards.unverifiedRatings > 0
                  ? ` · Ratings unavailable for ${planReview.mailCards.unverifiedRatings}`
                  : null}
              </p>
              {planReview.mailCards.observer ? (
                <p className="mt-1 text-muted">
                  Email card work · {planReview.mailCards.observer.observerCap} held by the daily
                  work limit · {planReview.mailCards.observer.modelBudget} held by the model budget
                  · {planReview.mailCards.observer.unresolved} without a settled outcome
                </p>
              ) : (
                <p className="mt-1 text-muted">Email card work counts are unavailable.</p>
              )}
            </div>
          ) : planReview?.mailCards === null ? (
            <p className="mt-1 text-sm text-muted">Saved email card counts are unavailable.</p>
          ) : null}
          {planReview?.scheduledKinds === null ? (
            <p className="mt-1 text-sm text-muted">
              Morning Briefing suggestion counts are unavailable.
            </p>
          ) : null}
        </section>
      ) : null}

      {proactivePublications ? (
        <ProactivePublishingCosts
          publishingCosts={proactivePublications.publishingCosts}
          missingKinds={proactivePublications.missingPublicationKinds}
        />
      ) : null}

      {rows.length === 0 ? (
        <EmptyState
          icon={<ListChecks className="size-5" />}
          action={
            archived || filter !== 'all' ? (
              <Link href="/tasks" className={btn.outline}>
                {archived ? 'Current activity' : 'Clear filter'}
              </Link>
            ) : (
              <Link href="/chat" className={btn.outline}>
                Start in chat
              </Link>
            )
          }
        >
          {archived
            ? 'No archived activity.'
            : filter === 'all'
              ? 'No task activity yet.'
              : `No ${FILTERS.find((item) => item.value === filter)?.label.toLowerCase()} task activity.`}
        </EmptyState>
      ) : (
        <div className="mt-8 flex flex-col gap-8">
          {groups.map((group) => (
            <section key={group.day}>
              <h2 className="mb-3 text-lg font-semibold text-strong">{group.label}</h2>
              <div className={cardShellClass}>
                {group.items.map((task, index) => {
                  const Icon = taskIcon[task.status as keyof typeof taskIcon] ?? Clock3;
                  const shownStatus = displayTaskStatus(task.status, !task.stuckWaiting);
                  const terminal = terminalTaskStatuses.includes(
                    task.status as (typeof terminalTaskStatuses)[number],
                  );
                  const spendingOperationId =
                    'estimatedCostOperationId' in task &&
                    typeof task.estimatedCostOperationId === 'string' &&
                    task.estimatedCostOperationId
                      ? task.estimatedCostOperationId
                      : null;
                  return (
                    // Each row leads somewhere, so it lights up under the
                    // pointer — scanning a long day of activity should feel
                    // like a list you can move through, not a static table.
                    <article
                      key={task.id}
                      className={`grid grid-cols-[2rem_minmax(0,1fr)] gap-3 px-4 py-4 motion-safe:transition-colors hover:bg-sunken/40 sm:grid-cols-[2rem_minmax(0,1fr)_auto] sm:items-center sm:px-5 ${
                        index > 0 ? 'border-t border-edge' : ''
                      }`}
                    >
                      <span
                        className={`inline-flex size-8 items-center justify-center rounded-xl bg-sunken text-muted ${
                          task.status === 'running' ? 'text-accent' : ''
                        }`}
                      >
                        <Icon
                          className={`size-4 ${task.status === 'running' ? 'motion-safe:animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            href={`/tasks/${task.id}`}
                            className={`${cardTitleClass} hover:underline`}
                          >
                            {task.title || taskTypeLabel(task.type)}
                          </Link>
                          <StatusChip status={shownStatus} />
                        </div>
                        <p className="mt-1 line-clamp-2 text-sm leading-5 text-muted">
                          {truncate(stripMarkdown(task.progress), 180) || 'No update recorded yet.'}
                        </p>
                        <SpendingActivityReview
                          status={task.status}
                          operationId={spendingOperationId}
                        />
                        <MetaLine
                          className="mt-1.5"
                          segments={[
                            `Started by ${trustLabel(task.trust)}`,
                            `${formatUsd(task.spentUsd)} of ${formatUsd(task.budgetUsdLimit)}`,
                            `Updated ${relativeTime(task.updatedAt, now)}`,
                          ]}
                        />
                      </div>
                      {archived ||
                      terminal ||
                      (task.status === 'needs_attention' && !task.hasPendingApproval) ? (
                        <div className="col-start-2 flex items-center gap-2 sm:col-start-auto sm:justify-end">
                          {archived ? (
                            <form action={restoreTask.bind(null, task.id)}>
                              <SubmitButton size="sm" pendingLabel="Restoring…">
                                Restore
                              </SubmitButton>
                            </form>
                          ) : (
                            <form action={archiveTask.bind(null, task.id)}>
                              <SubmitButton size="sm" pendingLabel="Archiving…">
                                Archive
                              </SubmitButton>
                            </form>
                          )}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </PageShell>
  );
}
