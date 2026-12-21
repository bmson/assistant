import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareModelEvaluationDirectories } from './compare-model-evaluations.js';
import { EvaluationLedger, MODEL_EVALUATION_CASES } from './model-evaluation.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

async function scriptedRun(model: string, fails = false, repeats = 1, provider = 'scripted') {
  const ids = ['proactive-briefing-lead', 'household-pickup-conflict', 'email-school-deadline'];
  const cases = MODEL_EVALUATION_CASES.filter((test) => ids.includes(test.id));
  expect(cases).toHaveLength(ids.length);
  const corpus = JSON.stringify(cases);
  const catalog = JSON.stringify({ data: ['synthetic/a', 'synthetic/b'] });
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const sha = 'a'.repeat(64);
  // Fabricate the on-disk wire format with the real ledger. No provider is called.
  const run = {
    runId: randomUUID(),
    mode: 'live',
    status: 'prepared',
    startedAt: '2026-12-14T12:00:00Z',
    models: [model],
    cases: ids,
    criticalCases: ids,
    caseMetadata: cases.map(({ id, role, kind, critical }) => ({ id, role, kind, critical })),
    repeats,
    sourceCommit: 'a'.repeat(40),
    sourceDirty: false,
    routerSha256: sha,
    providerSha256: sha,
    evaluationHarnessSha256: sha,
    corpusSha256: hash(corpus),
    catalogSha256: hash(catalog),
    runtime: { node: 'fixture', platform: 'fixture', arch: 'fixture' },
    sdkVersions: { ai: 'fixture', zod: 'fixture' },
    settings: {
      maxRetries: 0,
      additionalInputTokens: 2048,
      maxOutputTokens: 768,
      timeoutMs: 60_000,
      reasoning: 'production provider/role policy',
    },
    reasoningVariant: 'production-policy',
    budgetUsd: 1,
  };
  const ledger = new EvaluationLedger(1);
  const rows = [];
  for (const [index, { test, repeat }] of cases
    .flatMap((test) => Array.from({ length: repeats }, (_, index) => ({ test, repeat: index + 1 })))
    .entries()) {
    const start = ledger.reservationsSince(0).length;
    const entryStart = ledger.entries.length;
    const prices = fails && index === 0 ? [0.01, 0.02] : [fails && index === 1 ? 0.03 : 0.02];
    for (const [attempt, price] of prices.entries()) {
      const reservation = await ledger.withOutcome(
        { runId: run.runId, model, case: test.id, repeat },
        () => ledger.reserve({ source: 'model', estimatedUsd: price }),
      );
      if (!reservation.ok) throw new Error('Unexpected fixture budget rejection');
      const requestId = `generation-${model}-${index}-${attempt}`;
      await ledger.beginAttempt(reservation.reservationId, {
        provider,
        model,
        role: test.role,
        requestDigest: hash(requestId),
        inputTokenEstimate: 100,
        outputTokenLimit: 768,
        reasoning: 'enabled',
      });
      await ledger.reconcile(reservation.reservationId, {
        usd: price,
        evidence: {
          basis: 'provider_reported',
          provider,
          model,
          requestId,
          endpoint: provider === 'scripted' ? 'fixture' : 'example-endpoint',
          modelUsage: { inputTokens: 100, outputTokens: 20, accounting: 'provider-reported' },
        },
      });
    }
    const passed = !fails || index !== 1;
    rows.push({
      model,
      case: test.id,
      role: test.role,
      kind: test.kind,
      critical: test.critical,
      repeat,
      status: passed ? 'passed' : 'request_failure',
      passed,
      errors: passed ? [] : ['scripted paid call failed'],
      requestedReasoning: 'production-policy',
      effectiveReasoningModes: prices.map(() => 'enabled'),
      calls: passed
        ? [
            {
              model,
              role: test.role,
              openrouterGenerationId: `generation-${model}-${index}-${prices.length - 1}`,
            },
          ]
        : [],
      durationMs: 10,
      heldUsd: 0,
      costUsd: prices.reduce((sum, price) => sum + price, 0),
      costEvidence: ledger.entries.slice(entryStart).map((entry) => entry.basis),
      accountingReceipts: ledger.receiptsForReservations(ledger.reservationsSince(start)),
      uncorrelatedCostEvents: ledger.uncorrelatedCostEventsSince(0),
    });
  }
  return {
    corpus,
    catalog,
    run,
    results: {
      ...run,
      heldUsd: ledger.heldUsd,
      accountedUsd: ledger.spentUsd,
      accounting: ledger.entries,
      accountingSnapshot: ledger.accountingSnapshot,
      results: rows,
    },
    completion: {
      status: 'complete',
      completedAt: '2026-12-14T12:01:00Z',
      accountingReceiptCoverageComplete: true,
      attempted: rows.length,
      planned: rows.length,
    },
  };
}

type Fixture = Awaited<ReturnType<typeof scriptedRun>>;

async function writeFixture(fixture: Fixture) {
  const directory = await mkdtemp(join(tmpdir(), 'assistant-model-comparison-'));
  directories.push(directory);
  const resultsText = JSON.stringify(fixture.results);
  const completion = {
    ...fixture.completion,
    runId: fixture.run.runId,
    resultsSha256: createHash('sha256').update(resultsText).digest('hex'),
  };
  await Promise.all(
    Object.entries({
      'run.json': JSON.stringify(fixture.run),
      'results.json': resultsText,
      'completion.json': JSON.stringify(completion),
      'corpus.json': fixture.corpus,
      'catalog.json': fixture.catalog,
    }).map(([name, bytes]) => writeFile(join(directory, name), bytes)),
  );
  return directory;
}

describe('offline model evaluation directory comparator', () => {
  it('compares matched candidates and counts settled failed calls and retries', async () => {
    const paths = await Promise.all([
      scriptedRun('synthetic/a', true).then(writeFixture),
      scriptedRun('synthetic/b').then(writeFixture),
    ]);
    const comparison = await compareModelEvaluationDirectories(paths);
    const [a, b] = comparison.summaries.filter((row) => row.role === null);
    expect(comparison.provider).toBe('scripted');
    expect(comparison.scope).toBe('simulation');
    expect(comparison.costBasis).toMatch(/simulated/i);
    expect(comparison.summaries.every((row) => row.scope === 'simulation')).toBe(true);
    await expect(
      compareModelEvaluationDirectories(paths, { requireOpenRouter: true }),
    ).rejects.toThrow('OpenRouter receipts required');
    expect(a?.passed).toBe(2);
    expect(a?.accountedCostPerSuccessUsd).toBeCloseTo(0.04);
    expect(b?.accountedCostPerSuccessUsd).toBeCloseTo(0.02);
    expect(comparison.criticalFailures).toEqual([
      {
        model: 'synthetic/a',
        case: 'household-pickup-conflict',
        repeat: 1,
        status: 'request_failure',
      },
    ]);
  });

  it('distinguishes OpenRouter receipt format from proof of a live trial', async () => {
    const paths = await Promise.all([
      scriptedRun('example/first', false, 1, 'openrouter').then(writeFixture),
      scriptedRun('example/second', false, 1, 'openrouter').then(writeFixture),
    ]);
    const comparison = await compareModelEvaluationDirectories(paths, { requireOpenRouter: true });
    expect(comparison.provider).toBe('openrouter');
    expect(comparison.scope).toBe('openrouter-receipts');
    expect(comparison.summaries.every((row) => row.scope === 'openrouter-receipts')).toBe(true);
    expect(comparison.costBasis).toContain('independent verification');
  });

  it('rejects mixed provider evidence across candidates', async () => {
    const paths = await Promise.all([
      scriptedRun('example/first', false, 1, 'openrouter').then(writeFixture),
      scriptedRun('example/second').then(writeFixture),
    ]);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('same provider');
  });

  it('rejects a scripted first attempt even when its retry and all other attempts use OpenRouter', async () => {
    const a = await scriptedRun('example/first', true, 1, 'openrouter');
    const global = a.results.accountingSnapshot.reservations[0];
    const local = a.results.results[0]?.accountingReceipts.receipts[0];
    for (const receipt of [global, local]) {
      if (!receipt?.attempt || !receipt.evidence) throw new Error('Expected a settled attempt');
      receipt.attempt.provider = 'scripted';
      receipt.evidence.provider = 'scripted';
    }
    const paths = await Promise.all([
      writeFixture(a),
      scriptedRun('example/second', false, 1, 'openrouter').then(writeFixture),
    ]);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('same provider');
  });

  it('refuses to classify an unsupported provider as live or simulated', async () => {
    const paths = await Promise.all([
      scriptedRun('example/first', false, 1, 'unknown').then(writeFixture),
      scriptedRun('example/second', false, 1, 'unknown').then(writeFixture),
    ]);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('Unsupported provider');
  });

  it('rejects swapping repeat labels while the receipt attribution remains intact', async () => {
    const a = await scriptedRun('synthetic/a', false, 2);
    const [first, second] = a.results.results;
    if (!first || !second) throw new Error('Expected two repeat rows');
    [first.repeat, second.repeat] = [second.repeat, first.repeat];
    const paths = await Promise.all([
      writeFixture(a),
      scriptedRun('synthetic/b', false, 2).then(writeFixture),
    ]);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('outcome binding');
  });

  it('rejects a completion marker copied from another run with the same counts and timestamps', async () => {
    const paths = await Promise.all([
      scriptedRun('synthetic/a').then(writeFixture),
      scriptedRun('synthetic/b').then(writeFixture),
    ]);
    const [a, b] = paths;
    await writeFile(join(a, 'completion.json'), await readFile(join(b, 'completion.json')));
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('completion binding');
  });

  it('rejects results bytes edited after completion even when parsed rows are unchanged', async () => {
    const paths = await Promise.all([
      scriptedRun('synthetic/a').then(writeFixture),
      scriptedRun('synthetic/b').then(writeFixture),
    ]);
    const path = join(paths[0], 'results.json');
    const result = await readFile(path, 'utf8');
    await writeFile(path, `${result}\n`);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('completion binding');
  });

  it('leaves older readable artifacts intact and refuses comparison without bindings', async () => {
    const paths = await Promise.all([
      scriptedRun('synthetic/a').then(writeFixture),
      scriptedRun('synthetic/b').then(writeFixture),
    ]);
    const path = join(paths[0], 'run.json');
    const { runId: _runId, ...legacy } = JSON.parse(await readFile(path, 'utf8'));
    const bytes = JSON.stringify(legacy);
    await writeFile(path, bytes);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow('runId');
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect(legacy.models).toEqual(['synthetic/a']);
  });

  it.each<[string, (fixture: Fixture) => void, string]>([
    [
      'corpus drift',
      (fixture) => {
        fixture.corpus += ' ';
      },
      'checksum mismatch',
    ],
    [
      'settings drift',
      (fixture) => {
        fixture.run.settings.timeoutMs += 1;
        fixture.results.settings.timeoutMs += 1;
      },
      'Runs must match',
    ],
    [
      'terminal marker',
      (fixture) => {
        fixture.completion.attempted -= 1;
      },
      'Incomplete|incomplete',
    ],
    [
      'duplicate outcome',
      (fixture) => {
        fixture.results.results[1] = fixture.results
          .results[0] as Fixture['results']['results'][number];
      },
      'duplicate',
    ],
    [
      'missing attempt',
      (fixture) => {
        fixture.results.results[0]?.accountingReceipts.receipts.pop();
      },
      'all attempts',
    ],
    [
      'misattributed settled attempt',
      (fixture) => {
        const row = fixture.results.results[0];
        const global = fixture.results.accountingSnapshot.reservations[0];
        const local = row?.accountingReceipts.receipts[0];
        if (global?.attempt && local?.attempt) {
          global.attempt.model = 'synthetic/elsewhere';
          local.attempt.model = 'synthetic/elsewhere';
        }
      },
      'misattributed settled attempt',
    ],
    [
      'unmatched model call',
      (fixture) => {
        const call = fixture.results.results[0]?.calls[0];
        if (call) call.openrouterGenerationId = 'missing-receipt';
      },
      'matching settled attempt',
    ],
    [
      'omitted charge',
      (fixture) => {
        fixture.results.accounting.pop();
      },
      'Run ledger',
    ],
    [
      'unresolved accounting',
      (fixture) => {
        fixture.results.heldUsd = 0.01;
      },
      'heldUsd',
    ],
    [
      'plan-only artifact',
      (fixture) => {
        fixture.run.mode = 'plan';
      },
      '"live"',
    ],
  ])('refuses %s', async (_name, mutate, error) => {
    const a = await scriptedRun('synthetic/a', true);
    mutate(a);
    const paths = await Promise.all([
      writeFixture(a),
      scriptedRun('synthetic/b').then(writeFixture),
    ]);
    await expect(compareModelEvaluationDirectories(paths)).rejects.toThrow(new RegExp(error));
  });
});
