import { type CadenceRead, selectWeeklyReconnects } from '@assistant/persistence';
import Link from 'next/link';

export function ReconnectPreview({ read }: { read: CadenceRead | null }) {
  const reconnects = read ? selectWeeklyReconnects(read) : [];
  if (read && !read.people.length) return null;
  return (
    <section
      className="mt-6 rounded-xl border border-edge bg-raised p-4"
      aria-labelledby="reconnect-preview"
    >
      <h2 id="reconnect-preview" className="font-semibold">
        This week’s reconnects
      </h2>
      {reconnects.length ? (
        <ul className="mt-3 space-y-3">
          {reconnects.map((person) => (
            <li key={person.personId}>
              <Link className="font-medium underline" href={`/people/${person.personId}`}>
                {person.name}
              </Link>
              <p className="text-sm text-muted">
                Last observed email was {person.elapsedDays}{' '}
                {person.elapsedDays === 1 ? 'day' : 'days'} ago. Your reconnect interval is{' '}
                {person.reconnectEveryDays} {person.reconnectEveryDays === 1 ? 'day' : 'days'}.
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-muted">
          {!read || read.coverage.email === 'unavailable'
            ? 'Email evidence is temporarily unavailable.'
            : read.people.some(
                  (person) =>
                    person.evidence === 'unknown' || person.evidence === 'outside_permission',
                )
              ? 'There is no grounded suggestion for this week. Some people have no usable email evidence.'
              : 'No one with observed email is due for a reconnect this week.'}
        </p>
      )}
    </section>
  );
}
