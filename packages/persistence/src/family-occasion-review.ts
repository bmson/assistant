import { createHash } from 'node:crypto';
import type { ProfileOccasionCommandInput } from './profile-occasion-command.js';
import type { Records } from './records.js';

export const FAMILY_OCCASION_SOURCE = 'family-occasion-review';
export type FamilyOccasionKind = 'birthday' | 'anniversary';

export function isFamilyOccasionSlot(kind: string, label: string): boolean {
  return kind === 'birthday' || (kind === 'anniversary' && !label.trim());
}

export function belongsToFamilyOccasion(
  row: Pick<Records['occasions'], 'kind' | 'source' | 'label'>,
  kind: FamilyOccasionKind,
): boolean {
  return (
    row.kind === kind &&
    (row.source === FAMILY_OCCASION_SOURCE || isFamilyOccasionSlot(kind, row.label))
  );
}

export interface FamilyOccasionChoice extends ProfileOccasionCommandInput {
  kind: FamilyOccasionKind;
  deceased: boolean;
  expected: string;
  /** A selected Contacts import can only create an empty birthday slot. */
  selectedContactOperationId?: string;
}

export interface FamilyOccasionWriter {
  confirmFamilyOccasion(input: FamilyOccasionChoice): Promise<Records['occasions'] | null>;
}

/** The owner confirms against the exact set of rows shown in review. */
export function familyOccasionRevision(
  rows: readonly Records['occasions'][],
  identityRevision: string,
): string {
  return createHash('sha256')
    .update(identityRevision)
    .update(
      JSON.stringify(
        [...rows]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((row) => [
            row.id,
            row.contactId,
            row.kind,
            row.month,
            row.day,
            row.year,
            row.notes,
            row.label,
            row.recurrence,
            row.leadDays,
            row.ownerConfirmed,
            row.quarantined,
            row.originTrust,
            row.source,
            row.deceased ?? false,
            row.updatedAt,
          ]),
      ),
    )
    .digest('hex');
}

export function matchesFamilyOccasionChoice(
  row: Records['occasions'],
  choice: FamilyOccasionChoice,
) {
  return (
    row.source === FAMILY_OCCASION_SOURCE &&
    row.ownerConfirmed &&
    !row.quarantined &&
    row.recurrence === 'annual' &&
    row.month === choice.month &&
    row.day === choice.day &&
    row.year === choice.year &&
    Boolean(row.deceased) === choice.deceased
  );
}
