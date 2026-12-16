import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const indexSpec = JSON.parse(
  readFileSync(resolve(root, 'infra/gcp/firestore/firestore.indexes.json'), 'utf8'),
) as {
  indexes: Array<{
    collectionGroup: string;
    queryScope: string;
    fields: Array<{ fieldPath: string; order?: string }>;
  }>;
};

function source(path: string): string {
  return readFileSync(resolve(root, path), 'utf8').replace(/\s+/g, ' ');
}

function expectIndex(
  collectionGroup: string,
  fields: Array<{ fieldPath: string; order: 'ASCENDING' }>,
): void {
  expect(
    indexSpec.indexes.filter(
      (index) =>
        index.collectionGroup === collectionGroup &&
        index.queryScope === 'COLLECTION' &&
        JSON.stringify(index.fields) === JSON.stringify(fields),
    ),
  ).toHaveLength(1);
}

describe('Firestore maintenance query index contracts', () => {
  it('supports paged stale reservation scans by status, time and document ID', () => {
    const costs = source('packages/firestore/src/costs.ts');
    const start = costs.indexOf('private async staleReservationPage(');
    const end = costs.indexOf('async releaseStale(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const query = costs.slice(start, end);
    const sweep = costs.slice(end);

    expect(query).toContain("const field = status === 'held' ? 'createdAt' : 'attemptStartedAt'");
    expect(query).toContain(".collection('costReservations')");
    expect(query).toContain(".where('status', '==', status)");
    expect(query).toContain(".where(field, '<', cutoff)");
    expect(query).toContain('.orderBy(field) .orderBy(FieldPath.documentId())');
    expect(query).toContain('.startAfter(new Timestamp(position[0], position[1]), position[2])');
    expect(query).toContain('.limit(batch).get()');

    for (const [status, fieldPath] of [
      ['held', 'createdAt'],
      ['dispatching', 'attemptStartedAt'],
    ] as const) {
      expect(sweep).toContain(`this.staleReservationPage('${status}', cutoff, batch)`);
      // Firestore appends the document ID in the final field's direction.
      expectIndex('costReservations', [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath, order: 'ASCENDING' },
      ]);
    }
  });

  it('supports pending and failed watch-effect polling ordered by update time', () => {
    const watches = source('packages/firestore/src/watches.ts');
    const start = watches.indexOf('async pendingFireEffects(');
    const end = watches.indexOf('async fireEffectsForFire(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const query = watches.slice(start, end);

    expect(query).toContain(".collection('watchFireEffects')");
    expect(query).toContain(".where('agentId', '==', agentId)");
    expect(query).toContain(".where('status', '==', 'pending')");
    expect(query).toContain(".where('status', '==', 'failed')");
    expect(query.match(/\.orderBy\('updatedAt'\)/g)).toHaveLength(2);
    expect(query.match(/\.limit\(cap\) \.get\(\)/g)).toHaveLength(2);
    expectIndex('watchFireEffects', [
      { fieldPath: 'agentId', order: 'ASCENDING' },
      { fieldPath: 'status', order: 'ASCENDING' },
      { fieldPath: 'updatedAt', order: 'ASCENDING' },
    ]);
  });
});
