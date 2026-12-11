import { getRelationshipCadence } from '@/lib/server';

/** The People label uses the same admitted evidence as reconnect suggestions. */
export async function readPeopleLastContactLabels(now: Date) {
  try {
    const { lastContacts, timeZone } = await (await getRelationshipCadence()).read(now);
    const date = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'medium' });
    return new Map(
      Array.from(lastContacts ?? [], ([personId, { occurredAt, sourceKind, ownerReported }]) => {
        const reason =
          sourceKind === 'calendar'
            ? 'Meeting you confirmed'
            : sourceKind === 'message'
              ? ownerReported
                ? 'Text exchange you reported'
                : 'Text receipt you confirmed'
              : 'Observed email';
        return [personId, `Last contact · ${date.format(new Date(occurredAt))} · ${reason}`];
      }),
    );
  } catch {
    return new Map<string, string>();
  }
}
