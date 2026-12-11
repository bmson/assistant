import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Emulator tests skip themselves unless FIRESTORE_EMULATOR_HOST is set, and only
 * `pnpm test:firestore` sets it. A test file its list doesn't name never runs in CI.
 */
export const EMULATOR_TEST_PATTERNS = [
  '*.firestore.test.ts',
  '*.firestore.test.tsx',
  '*.emulator.test.ts',
  '*.emulator.test.tsx',
];

/** Entries of the `files` list in scripts/test-firestore.ts: test files or directories. */
export function suiteEntries(source: string): string[] {
  const list = /\nconst files = \[\n([\s\S]*?)\n\];\n/.exec(source)?.[1];
  const entries = list
    ? [...list.matchAll(/^\s*'([^']+)',$/gm)].map((match) => match[1] ?? '')
    : [];
  if (!entries.length)
    throw new Error('Could not read the files list in scripts/test-firestore.ts');
  return entries;
}

export function unlistedEmulatorTests(testFiles: string[], entries: string[]): string[] {
  return testFiles.filter(
    (file) =>
      !entries.some((entry) => file === entry || file.startsWith(`${entry.replace(/\/$/, '')}/`)),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const entries = suiteEntries(
    readFileSync(new URL('./test-firestore.ts', import.meta.url), 'utf8'),
  );
  const testFiles = execFileSync('git', ['ls-files', '--', ...EMULATOR_TEST_PATTERNS], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  const missing = unlistedEmulatorTests(testFiles, entries);
  if (missing.length) {
    console.error(
      `Add these emulator tests to the files list in scripts/test-firestore.ts, or no CI job runs them:\n${missing.map((file) => `  ${file}`).join('\n')}`,
    );
    process.exit(1);
  }
  console.log(`All ${testFiles.length} emulator test files are in the Firestore suite.`);
}
