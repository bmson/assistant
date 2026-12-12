import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { suiteEntries } from './check-firestore-suite.js';
import { replayBenchmarkFiles } from './proactive-replay/benchmark-files.js';

/**
 * Splits the Firestore suite across CI runners. Each shard runs on its own runner with
 * its own emulator and PostgreSQL database, and files stay serial inside a shard.
 *
 * The inventory is the exact file list that the suite entries in scripts/test-firestore.ts
 * select. Files go to the least-loaded shard, longest first, weighed by the durations in
 * firestore-shard-timings.json; a file without a recorded duration weighs the median.
 * Shard 1 holds every file that writes proactive replay evidence, so the scorecard is
 * generated there from one run.
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const timingsUrl = new URL('./firestore-shard-timings.json', import.meta.url);

export type Shard = { index: number; files: string[]; estimatedMs: number };

export type ShardReport = {
  shard: number;
  success: boolean;
  files: string[];
  tests: number;
  failedTests: number;
  skippedTests: number;
  wallMs: number;
  durations: Record<string, number>;
};

export function parseShard(value: string): { index: number; count: number } {
  const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || index > count) throw new Error(`Expected --shard=<index>/<count>, got ${value}`);
  return { index, count };
}

/** The test files the suite entries select, relative to the repository and sorted. */
export function suiteInventory(entries: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-firestore-inventory-'));
  try {
    const output = join(directory, 'files.json');
    const result = spawnSync(
      'pnpm',
      ['exec', 'vitest', 'list', '--filesOnly', `--json=${output}`, ...entries],
      { cwd: repoRoot, env, encoding: 'utf8' },
    );
    if (result.status !== 0)
      throw new Error(`vitest list failed:\n${result.stderr || result.stdout}`);
    const listed = JSON.parse(readFileSync(output, 'utf8')) as { file: string }[];
    return [...new Set(listed.map(({ file }) => relative(repoRoot, file)))].sort();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Files that write proactive replay evidence. They share shard 1 with the scorecard. */
export function scorecardFiles(
  inventory: string[],
  read = (file: string) => readFileSync(join(repoRoot, file), 'utf8'),
): Set<string> {
  return new Set(
    inventory.filter(
      (file) =>
        replayBenchmarkFiles.includes(file) || read(file).includes('ASSISTANT_REPLAY_SCORE_TEMP'),
    ),
  );
}

export function planShards(
  inventory: string[],
  count: number,
  durations: Record<string, number>,
  pinned: ReadonlySet<string>,
): Shard[] {
  const recorded = inventory
    .map((file) => durations[file])
    .filter((ms): ms is number => typeof ms === 'number')
    .sort((a, b) => a - b);
  const fallback = recorded[Math.floor(recorded.length / 2)] ?? 1000;
  const weight = (file: string) => durations[file] ?? fallback;
  const shards: Shard[] = Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    files: [],
    estimatedMs: 0,
  }));
  const place = (shard: Shard, file: string) => {
    shard.files.push(file);
    shard.estimatedMs += weight(file);
  };
  const [first] = shards;
  if (!first) throw new Error('A plan needs at least one shard.');
  for (const file of inventory) if (pinned.has(file)) place(first, file);
  const rest = inventory
    .filter((file) => !pinned.has(file))
    .sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
  for (const file of rest)
    place(
      shards.reduce((least, shard) => (shard.estimatedMs < least.estimatedMs ? shard : least)),
      file,
    );
  for (const shard of shards) shard.files.sort();
  return shards;
}

export function readTimings(): Record<string, number> {
  return (JSON.parse(readFileSync(timingsUrl, 'utf8')) as { durations: Record<string, number> })
    .durations;
}

/** The files one shard runs. Throws rather than return none, which would run everything. */
export function shardFiles(
  entries: string[],
  shard: { index: number; count: number },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const inventory = suiteInventory(entries, env);
  const plan = planShards(inventory, shard.count, readTimings(), scorecardFiles(inventory));
  const files = plan[shard.index - 1]?.files ?? [];
  if (!files.length) throw new Error(`Firestore shard ${shard.index}/${shard.count} has no files.`);
  const minutes = Math.round((plan[shard.index - 1]?.estimatedMs ?? 0) / 60_000);
  console.log(
    `Firestore shard ${shard.index}/${shard.count}: ${files.length} of ${inventory.length} files, about ${minutes} min by recorded durations.`,
  );
  return files;
}

type VitestJsonReport = {
  success: boolean;
  startTime: number;
  numTotalTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  testResults: { name: string; status: string; startTime: number; endTime: number }[];
};

export function shardReport(shard: number, report: VitestJsonReport): ShardReport {
  const files = report.testResults.map(({ name }) => relative(repoRoot, name));
  const ends = report.testResults.map(({ endTime }) => endTime);
  return {
    shard,
    success: report.success,
    files,
    tests: report.numTotalTests,
    failedTests: report.numFailedTests,
    skippedTests: report.numPendingTests + report.numTodoTests,
    wallMs: ends.length ? Math.max(...ends) - report.startTime : 0,
    durations: Object.fromEntries(
      report.testResults.map(({ name, startTime, endTime }) => [
        relative(repoRoot, name),
        Math.round(endTime - startTime),
      ]),
    ),
  };
}

/** Why a sharded run does not stand in for the whole suite; empty when it does. */
export function coverageProblems(
  inventory: string[],
  count: number,
  reports: ShardReport[],
): string[] {
  const problems: string[] = [];
  for (let shard = 1; shard <= count; shard += 1) {
    const found = reports.filter((report) => report.shard === shard).length;
    if (found !== 1) problems.push(`expected one report for shard ${shard}, found ${found}`);
  }
  for (const report of reports)
    if (report.shard < 1 || report.shard > count)
      problems.push(`report for shard ${report.shard} is outside 1-${count}`);
  const ranIn = new Map<string, number>();
  for (const report of reports) {
    for (const file of report.files) {
      const earlier = ranIn.get(file);
      if (earlier === undefined) ranIn.set(file, report.shard);
      else problems.push(`${file} ran in shard ${earlier} and shard ${report.shard}`);
    }
  }
  const expected = new Set(inventory);
  for (const file of inventory) if (!ranIn.has(file)) problems.push(`${file} did not run`);
  for (const file of ranIn.keys())
    if (!expected.has(file)) problems.push(`${file} ran but is not in the suite`);
  for (const report of reports) if (!report.success) problems.push(`shard ${report.shard} failed`);
  return problems;
}

function readShardReport(path: string): ShardReport {
  const shard = Number(/firestore-shard-(\d+)\.json$/.exec(basename(path))?.[1]);
  if (!shard) throw new Error(`Expected a firestore-shard-<n>.json report, got ${path}`);
  return shardReport(shard, JSON.parse(readFileSync(path, 'utf8')) as VitestJsonReport);
}

const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const count = Number(
    /^--shards=(\d+)$/.exec(rest.find((arg) => arg.startsWith('--shards=')) ?? '--shards=3')?.[1],
  );
  const paths = rest.filter((arg) => arg.endsWith('.json'));
  const entries = suiteEntries(
    readFileSync(new URL('./test-firestore.ts', import.meta.url), 'utf8'),
  );
  if (command === 'plan') {
    const inventory = suiteInventory(entries);
    const pinned = scorecardFiles(inventory);
    for (const shard of planShards(inventory, count, readTimings(), pinned))
      console.log(
        `shard ${shard.index}/${count}: ${shard.files.length} files, about ${minutes(shard.estimatedMs)}${shard.index === 1 ? `, with the ${pinned.size} scorecard files` : ''}`,
      );
  } else if (command === 'verify') {
    const inventory = suiteInventory(entries);
    const reports = paths.map(readShardReport).sort((a, b) => a.shard - b.shard);
    const problems = coverageProblems(inventory, count, reports);
    const summary = [
      `## Firestore suite in ${count} shards`,
      '',
      `${inventory.length} files in the suite inventory. ${problems.length ? `${problems.length} problems:` : 'Every file ran exactly once and every shard passed.'}`,
      ...problems.map((problem) => `- ${problem}`),
      '',
      '| Shard | Files | Tests | Failed | Skipped | Vitest wall time |',
      '| ---: | ---: | ---: | ---: | ---: | ---: |',
      ...reports.map(
        (r) =>
          `| ${r.shard} | ${r.files.length} | ${r.tests} | ${r.failedTests} | ${r.skippedTests} | ${minutes(r.wallMs)} |`,
      ),
      `| All | ${reports.reduce((n, r) => n + r.files.length, 0)} | ${reports.reduce((n, r) => n + r.tests, 0)} | ${reports.reduce((n, r) => n + r.failedTests, 0)} | ${reports.reduce((n, r) => n + r.skippedTests, 0)} | ${minutes(Math.max(0, ...reports.map((r) => r.wallMs)))} |`,
      '',
    ].join('\n');
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (problems.length) process.exitCode = 1;
  } else if (command === 'timings') {
    const durations = Object.assign({}, ...paths.map((path) => readShardReport(path).durations));
    const sorted = Object.fromEntries(
      Object.entries(durations).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(
      timingsUrl,
      `${JSON.stringify({ source: rest.find((arg) => arg.startsWith('--source='))?.slice(9) ?? 'shard reports', durations: sorted }, null, 2)}\n`,
    );
    console.log(`Recorded ${Object.keys(sorted).length} durations.`);
  } else {
    throw new Error(
      'Usage: tsx scripts/firestore-shards.ts plan|verify|timings [--shards=3] [firestore-shard-<n>.json ...] [--source=<run>]',
    );
  }
}
