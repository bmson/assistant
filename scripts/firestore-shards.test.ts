import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  coverageProblems,
  parseShard,
  planShards,
  type ShardReport,
  scorecardFiles,
  shardReport,
} from './firestore-shards.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe('Firestore suite shards', () => {
  it('parses a shard argument and rejects others', () => {
    expect(parseShard('--shard=2/3')).toEqual({ index: 2, count: 3 });
    for (const bad of ['--shard=0/3', '--shard=4/3', '--shard=1', '--shard=a/3', '--shards=1/3'])
      expect(() => parseShard(bad)).toThrow('Expected --shard=<index>/<count>');
  });

  it('pins scorecard files to shard 1 and balances the rest longest first', () => {
    const inventory = ['a', 'b', 'c', 'd', 'e', 'f', 'replay'];
    const durations = { a: 50, b: 40, c: 30, d: 20, e: 10, replay: 45 };
    const plan = planShards(inventory, 3, durations, new Set(['replay']));
    // f has no recorded duration, so it weighs the median of the recorded ones (40).
    expect(plan).toEqual([
      { index: 1, files: ['c', 'replay'], estimatedMs: 75 },
      { index: 2, files: ['a', 'd', 'e'], estimatedMs: 80 },
      { index: 3, files: ['b', 'f'], estimatedMs: 80 },
    ]);
    expect(plan.flatMap(({ files }) => files).sort()).toEqual(inventory);
    expect(planShards([...inventory].reverse(), 3, durations, new Set(['replay']))).toEqual(plan);
  });

  it('breaks equal durations by path so every runner computes the same plan', () => {
    const plan = planShards(['z', 'y', 'x', 'w'], 2, {}, new Set());
    expect(plan.map(({ files }) => files)).toEqual([
      ['w', 'y'],
      ['x', 'z'],
    ]);
  });

  it('keeps every replay benchmark file and evidence writer with the scorecard', () => {
    const sources: Record<string, string> = {
      'apps/agent/src/trip-pack-replay.test.ts': 'process.env.ASSISTANT_REPLAY_SCORE_TEMP',
      'apps/agent/src/briefing.test.ts': 'no evidence here',
    };
    const pinned = scorecardFiles(
      ['apps/agent/src/proactive-replay.test.ts', ...Object.keys(sources)],
      (file) => sources[file] ?? '',
    );
    expect([...pinned].sort()).toEqual([
      'apps/agent/src/proactive-replay.test.ts',
      'apps/agent/src/trip-pack-replay.test.ts',
    ]);
  });

  it('reads the files, tests and wall time of a vitest JSON report', () => {
    const report = shardReport(2, {
      success: true,
      startTime: 1_000,
      numTotalTests: 5,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 1,
      testResults: [
        {
          name: join(repoRoot, 'apps/web/a.test.ts'),
          status: 'passed',
          startTime: 1_100,
          endTime: 1_600,
        },
        {
          name: join(repoRoot, 'scripts/b.test.ts'),
          status: 'skipped',
          startTime: 1_600,
          endTime: 1_600,
        },
      ],
    });
    expect(report).toEqual({
      shard: 2,
      success: true,
      files: ['apps/web/a.test.ts', 'scripts/b.test.ts'],
      tests: 5,
      failedTests: 0,
      skippedTests: 2,
      wallMs: 600,
      durations: { 'apps/web/a.test.ts': 500, 'scripts/b.test.ts': 0 },
    });
  });

  it('accepts a run only when every file ran exactly once and every shard passed', () => {
    const report = (shard: number, files: string[], success = true): ShardReport => ({
      shard,
      success,
      files,
      tests: files.length,
      failedTests: 0,
      skippedTests: 0,
      wallMs: 1,
      durations: {},
    });
    const inventory = ['a', 'b', 'c'];
    expect(coverageProblems(inventory, 2, [report(1, ['a']), report(2, ['b', 'c'])])).toEqual([]);
    expect(
      coverageProblems(inventory, 3, [report(1, ['a', 'b']), report(2, ['b', 'd'], false)]),
    ).toEqual([
      'expected one report for shard 3, found 0',
      'b ran in shard 1 and shard 2',
      'c did not run',
      'd ran but is not in the suite',
      'shard 2 failed',
    ]);
  });
});
