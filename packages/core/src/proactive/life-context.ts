import { type BriefingInputs, commitmentIsActive } from '@assistant/persistence';
import { selectUpcomingOccasions } from '../memory/occasions.js';
import { collapseWhitespace, ownerDate, ownerTime, truncateAtBoundary } from '../owner-text.js';
import type { BriefingListItem } from '../workflow/briefing-card.js';

const DAY = 86_400_000;
const tidy = (value: string) => truncateAtBoundary(collapseWhitespace(value), 180);

/** The recorded time is known. Whether the owner has acted since then is not. */
export function briefingCommitmentDue(dueAt: Date, timeZone: string, now: Date) {
  const iso = dueAt.toISOString();
  const relative = ownerDate(iso, timeZone, now);
  const day =
    relative === 'Today' || relative === 'Tomorrow'
      ? relative.toLowerCase()
      : new Intl.DateTimeFormat('en-US', {
          timeZone,
          month: 'short',
          day: 'numeric',
          ...(dueAt < now ? { year: 'numeric' as const } : {}),
        }).format(dueAt);
  return `${dueAt < now ? 'Was due' : 'Due'} ${day} at ${ownerTime(iso, timeZone)}`;
}

/** Shared deterministic selection for both storage drivers. Civil dates never shift zones. */
export function briefingLifeContext(
  input: Pick<BriefingInputs, 'occasions' | 'commitments'>,
  now: Date,
  timeZone: string,
  commitmentAction?: (
    row: NonNullable<BriefingInputs['commitments']>[number],
  ) => BriefingListItem['commitmentAction'],
): { occasions: BriefingListItem[]; commitments: BriefingListItem[] } {
  const localDay = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const today = localDay.format(now);
  const civilNow = new Date(`${today}T12:00:00Z`);
  const occasions = selectUpcomingOccasions(
    (input.occasions ?? [])
      .filter((row) => {
        // An assistant's inference alone is not an established family date.
        if (
          (row.kind === 'birthday' && row.deceased) ||
          row.quarantined ||
          !(row.ownerConfirmed || row.originTrust === 'owner')
        )
          return false;
        if (row.recurrence !== 'annual' && row.recurrence !== 'once') return false;
        if (row.recurrence === 'once' && row.year === null) return false;
        const date = new Date(Date.UTC(row.year ?? 2000, row.month - 1, row.day));
        return date.getUTCMonth() === row.month - 1 && date.getUTCDate() === row.day;
      })
      .map((row) => ({ ...row, leadDays: Math.max(0, Math.min(30, row.leadDays)) })),
    { now: civilNow },
  )
    .slice(0, 6)
    .map((row) => ({
      title: `${tidy(row.contactName)} — ${tidy(row.label || row.kind)}`,
      detail:
        row.daysUntil === 0 ? 'Today' : `In ${row.daysUntil} day${row.daysUntil === 1 ? '' : 's'}`,
      meta: ownerDate(`${row.nextDate}T12:00:00Z`, 'UTC', civilNow),
    }));

  const lastUpdate = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'medium' });
  const tomorrow = new Date(+civilNow + DAY).toISOString().slice(0, 10);
  const seenCommitments = new Set<string>();
  const staleDays = (kind: string) => (kind === 'promise' || kind === 'waiting_on' ? 2 : 7);
  const commitments = (input.commitments ?? [])
    .filter((row) => commitmentIsActive(row, now))
    .filter((row) =>
      row.dueAt
        ? row.dueAt.getTime() <= now.getTime() + 7 * DAY
        : row.updatedAt.getTime() <= now.getTime() - staleDays(row.kind) * DAY,
    )
    // Give today and tomorrow space before applying the five-row limit.
    // Within the backlog the most recently missed date is the most relevant.
    .map((row) => {
      if (!row.dueAt) return { row, priority: 3, order: 0 };
      const day = localDay.format(row.dueAt);
      if (day === today || day === tomorrow) return { row, priority: 0, order: +row.dueAt };
      if (day < today) return { row, priority: 1, order: -row.dueAt };
      return { row, priority: 2, order: +row.dueAt };
    })
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        a.order - b.order ||
        +a.row.updatedAt - +b.row.updatedAt ||
        a.row.id.localeCompare(b.row.id),
    )
    .map(({ row }) => row)
    .filter((row) => {
      const key = `${row.kind}|${collapseWhitespace(row.title).toLowerCase()}|${row.dueAt?.toISOString() ?? ''}`;
      if (seenCommitments.has(key)) return false;
      seenCommitments.add(key);
      return true;
    })
    .slice(0, 5)
    .map((row) => {
      const action = commitmentAction?.(row);
      return {
        title: tidy(row.title),
        detail: row.dueAt
          ? briefingCommitmentDue(row.dueAt, timeZone, now)
          : `Last updated ${lastUpdate.format(row.updatedAt)}`,
        meta: row.dueAt && row.dueAt < now ? 'Past recorded due date' : 'Open commitment',
        ...(action ? { commitmentAction: action } : {}),
      };
    });
  return { occasions, commitments };
}
