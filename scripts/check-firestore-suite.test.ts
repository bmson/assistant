import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { suiteEntries, unlistedEmulatorTests } from './check-firestore-suite.js';

describe('Firestore suite coverage check', () => {
  it('reads the real suite list', () => {
    const entries = suiteEntries(
      readFileSync(new URL('./test-firestore.ts', import.meta.url), 'utf8'),
    );
    expect(entries).toContain('packages/firestore');
    expect(entries.length).toBeGreaterThan(100);
  });

  it('accepts files listed directly or under a listed directory', () => {
    expect(
      unlistedEmulatorTests(
        [
          'packages/firestore/src/a.firestore.test.ts',
          'apps/web/b.firestore.test.ts',
          'apps/web/c.firestore.test.ts',
          'packages/firestore-extra/d.emulator.test.ts',
        ],
        ['packages/firestore', 'apps/web/b.firestore.test.ts'],
      ),
    ).toEqual(['apps/web/c.firestore.test.ts', 'packages/firestore-extra/d.emulator.test.ts']);
  });

  it('fails loudly when the list cannot be found', () => {
    expect(() => suiteEntries('const other = [];\n')).toThrow('Could not read the files list');
  });
});
