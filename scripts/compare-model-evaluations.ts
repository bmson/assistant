import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { summarizeEvaluationCosts } from './model-evaluation.js';

// Compare local artifacts emitted by eval-models.ts. A reservation ceiling,
// unmatched callback, or incomplete terminal marker cannot establish outcome cost.
const label = z.string().trim().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const usd = z.number().nonnegative();
const empty = z.array(z.unknown()).length(0);
const reasoning = z.enum(['enabled', 'disabled', 'unsupported']);
const basis = z.enum(['provider_reported', 'token_rate']);
const caseMetadata = z.object({
  id: label,
  role: z.enum(['classify', 'extract', 'plan', 'reason', 'draft']),
  kind: z.enum(['object', 'tool', 'stream']),
  critical: z.boolean(),
});
const corpus = z
  .array(
    caseMetadata.extend({
      prompt: label,
      expected: z.record(z.string(), z.unknown()),
    }),
  )
  .min(1)
  .max(100);
const metadata = z.object({
  runId: z.uuid(),
  mode: z.literal('live'),
  status: z.literal('prepared'),
  startedAt: z.iso.datetime(),
  models: z.array(label).min(1).max(12),
  cases: z.array(label).min(1).max(100),
  criticalCases: z.array(label),
  caseMetadata: z.array(caseMetadata),
  repeats: z.number().int().min(1).max(5),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  sourceDirty: z.literal(false),
  routerSha256: digest,
  providerSha256: digest,
  evaluationHarnessSha256: digest,
  corpusSha256: digest,
  catalogSha256: digest,
  runtime: z.object({ node: label, platform: label, arch: label }),
  sdkVersions: z.record(z.string(), label),
  settings: z
    .object({
      maxRetries: z.number().int().nonnegative(),
      additionalInputTokens: z.number().int().nonnegative(),
      maxOutputTokens: z.number().int().positive(),
      timeoutMs: z.number().int().positive(),
      reasoning: label,
    })
    .passthrough(),
  reasoningVariant: z.literal('production-policy'),
  budgetUsd: z.number().positive(),
});
const completeness = {
  complete: z.literal(true),
  omittedReservationCount: z.literal(0),
};
const receipt = z
  .object({
    missing: empty,
    truncated: z.literal(false),
    complete: z.literal(true),
    outcome: z.object({
      runId: z.uuid(),
      model: label,
      case: label,
      repeat: z.number().int().positive(),
    }),
    reservationId: label,
    status: z.literal('reconciled'),
    reconciledUsd: usd,
    chargeOutcome: z.enum(['provider_reported', 'estimated']),
    attempt: z
      .object({
        provider: label,
        model: label,
        role: label,
        requestDigest: digest,
        inputTokenEstimate: z.number().int().nonnegative(),
        outputTokenLimit: z.number().int().positive(),
        reasoning,
        missing: empty,
        truncated: z.literal(false),
      })
      .passthrough(),
    evidence: z
      .object({
        provider: label,
        model: label,
        endpoint: label,
        requestId: label,
        basis,
        modelUsage: z
          .object({
            inputTokens: z.number().int().nonnegative(),
            outputTokens: z.number().int().nonnegative(),
            accounting: z.enum(['provider-reported', 'usage-rate-estimate']),
          })
          .passthrough(),
        missing: empty,
        truncated: z.literal(false),
      })
      .passthrough(),
  })
  .passthrough();
const accountEntry = z.object({ usd, basis });
const results = metadata.extend({
  heldUsd: z.literal(0),
  accountedUsd: usd,
  accounting: z.array(accountEntry),
  accountingSnapshot: z.object({
    ...completeness,
    omittedCostEventCount: z.literal(0),
    reservations: z.array(receipt),
    uncorrelatedCostEvents: empty,
    missing: empty,
  }),
  results: z.array(
    caseMetadata.omit({ id: true }).extend({
      model: label,
      case: label,
      repeat: z.number().int().positive(),
      status: z.enum(['passed', 'behavior_failure', 'compatibility_failure', 'request_failure']),
      passed: z.boolean(),
      errors: z.array(z.string()),
      requestedReasoning: z.literal('production-policy'),
      effectiveReasoningModes: z.array(reasoning).min(1),
      calls: z.array(
        z.object({
          model: label,
          role: label,
          openrouterGenerationId: label,
        }),
      ),
      durationMs: z.number().nonnegative(),
      costUsd: usd,
      heldUsd: z.literal(0),
      costEvidence: z.array(basis),
      accountingReceipts: z.object({
        ...completeness,
        omittedQueryCount: z.literal(0),
        receipts: z.array(receipt).min(1),
      }),
      uncorrelatedCostEvents: z.object({
        complete: z.literal(true),
        omittedCount: z.literal(0),
        events: empty,
      }),
    }),
  ),
});
const completion = z.object({
  runId: z.uuid(),
  resultsSha256: digest,
  status: z.literal('complete'),
  completedAt: z.iso.datetime(),
  accountingReceiptCoverageComplete: z.literal(true),
  attempted: z.number().int().positive(),
  planned: z.number().int().positive(),
});

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function readRun(directory: string) {
  const read = (path: string) => readFile(resolve(directory, path), 'utf8');
  const [planText, resultsBytes, completionText, corpusText, catalogText] = await Promise.all([
    read('run.json'),
    readFile(resolve(directory, 'results.json')),
    read('completion.json'),
    read('corpus.json'),
    read('catalog.json'),
  ]);
  const run = metadata.parse(JSON.parse(planText));
  const result = results.parse(JSON.parse(resultsBytes.toString('utf8')));
  const terminal = completion.parse(JSON.parse(completionText));
  const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  requireEvidence(
    isDeepStrictEqual(run, metadata.parse(result)),
    'Result metadata differs from run plan',
  );
  requireEvidence(
    terminal.runId === run.runId && terminal.resultsSha256 === sha256(resultsBytes),
    'Invalid completion binding to run and exact results bytes',
  );
  requireEvidence(
    run.corpusSha256 === sha256(corpusText) && run.catalogSha256 === sha256(catalogText),
    'Corpus or catalog checksum mismatch',
  );

  const inputs = corpus.parse(JSON.parse(corpusText));
  const expectedCases = inputs.filter((test) => run.cases.includes(test.id));
  requireEvidence(
    new Set(inputs.map((test) => test.id)).size === inputs.length &&
      isDeepStrictEqual(
        run.cases,
        expectedCases.map((test) => test.id),
      ) &&
      isDeepStrictEqual(
        run.criticalCases,
        expectedCases.filter((test) => test.critical).map((test) => test.id),
      ) &&
      isDeepStrictEqual(
        run.caseMetadata,
        expectedCases.map((test) => caseMetadata.parse(test)),
      ),
    'Case plan differs from captured corpus',
  );
  const planned = run.models.length * expectedCases.length * run.repeats;
  requireEvidence(
    Date.parse(terminal.completedAt) >= Date.parse(run.startedAt) &&
      new Set(run.models).size === run.models.length &&
      terminal.planned === planned &&
      terminal.attempted === planned &&
      result.results.length === planned,
    'Invalid terminal marker or incomplete outcomes',
  );

  const seenOutcomes = new Set<string>();
  const seenRequests = new Set<string>();
  const remaining = new Map(
    result.accountingSnapshot.reservations.map((item) => [item.reservationId, item]),
  );
  requireEvidence(
    remaining.size === result.accountingSnapshot.reservations.length,
    'Duplicate global reservation receipt',
  );
  const observedAccounting: z.infer<typeof accountEntry>[] = [];
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-12;

  for (const row of result.results) {
    const test = expectedCases.find((item) => item.id === row.case);
    const outcome = JSON.stringify([row.model, row.case, row.repeat]);
    requireEvidence(
      test &&
        row.role === test.role &&
        row.kind === test.kind &&
        row.critical === test.critical &&
        run.models.includes(row.model) &&
        row.repeat <= run.repeats &&
        !seenOutcomes.has(outcome) &&
        row.passed === (row.status === 'passed') &&
        row.passed === (row.errors.length === 0),
      'Missing, duplicate, or misattributed outcome',
    );
    seenOutcomes.add(outcome);

    const entries = row.accountingReceipts.receipts.map((item, index) => {
      const { attempt, evidence } = item;
      requireEvidence(
        item.outcome.runId === run.runId &&
          item.outcome.model === row.model &&
          item.outcome.case === row.case &&
          item.outcome.repeat === row.repeat,
        'Invalid settled attempt outcome binding',
      );
      const request = JSON.stringify([evidence.provider, evidence.endpoint, evidence.requestId]);
      const reported = evidence.basis === 'provider_reported';
      requireEvidence(
        isDeepStrictEqual(remaining.get(item.reservationId), item) &&
          !seenRequests.has(request) &&
          attempt.model === row.model &&
          evidence.model === row.model &&
          attempt.role === row.role &&
          attempt.provider === evidence.provider &&
          row.effectiveReasoningModes[index] === attempt.reasoning &&
          item.chargeOutcome === (reported ? 'provider_reported' : 'estimated') &&
          evidence.modelUsage.accounting ===
            (reported ? 'provider-reported' : 'usage-rate-estimate'),
        'Duplicate or misattributed settled attempt',
      );
      remaining.delete(item.reservationId);
      seenRequests.add(request);
      return { usd: item.reconciledUsd, basis: evidence.basis };
    });
    requireEvidence(
      entries.length === row.effectiveReasoningModes.length &&
        isDeepStrictEqual(
          entries.map((entry) => entry.basis),
          row.costEvidence,
        ) &&
        close(
          row.costUsd,
          entries.reduce((sum, entry) => sum + entry.usd, 0),
        ),
      'Outcome cost does not reconcile to all attempts',
    );
    const requestIds = new Set(
      row.accountingReceipts.receipts.map((item) => item.evidence.requestId),
    );
    requireEvidence(
      (!row.passed || row.calls.length > 0) &&
        row.calls.every(
          (call) =>
            call.model === row.model &&
            call.role === row.role &&
            requestIds.delete(call.openrouterGenerationId),
        ),
      'Model call is missing or lacks a matching settled attempt',
    );
    observedAccounting.push(...entries);
  }
  requireEvidence(
    remaining.size === 0 &&
      isDeepStrictEqual(observedAccounting, result.accounting) &&
      close(
        result.accountedUsd,
        observedAccounting.reduce((sum, entry) => sum + entry.usd, 0),
      ),
    'Run ledger does not reconcile to attributed attempts',
  );
  const { runId, models, startedAt: _startedAt, ...match } = run;
  return {
    runId,
    match,
    models,
    cases: expectedCases,
    rows: result.results,
    requests: [...seenRequests],
    providers: result.accountingSnapshot.reservations.map((item) => item.evidence.provider),
  };
}

export async function compareModelEvaluationDirectories(
  directories: readonly string[],
  options: { requireOpenRouter?: boolean } = {},
) {
  requireEvidence(
    directories.length >= 1 && directories.length <= 12,
    'Supply 1 to 12 completed evaluation directories',
  );
  const [first, ...rest] = await Promise.all(directories.map(readRun));
  requireEvidence(
    first && rest.every((run) => isDeepStrictEqual(run.match, first.match)),
    'Runs must match corpus, catalog, source and settings',
  );
  const runs = [first, ...rest];
  requireEvidence(
    new Set(runs.map((run) => run.runId)).size === runs.length,
    'Duplicate evaluation run ID',
  );
  const models = runs.flatMap((run) => run.models);
  requireEvidence(
    models.length >= 2 && new Set(models).size === models.length,
    'Comparison needs at least two distinct candidates with one plan each',
  );
  const requests = runs.flatMap((run) => run.requests);
  requireEvidence(
    new Set(requests).size === requests.length,
    'Provider request accounted in multiple runs',
  );
  // Scripted replays use the same mode and cost basis as the live runner.
  // Each reservation above has been matched to its attempt and outcome, including retries.
  const providers = new Set(runs.flatMap((run) => run.providers));
  requireEvidence(providers.size === 1, 'All attempts must use the same provider');
  const [provider] = providers;
  requireEvidence(provider === 'openrouter' || provider === 'scripted', 'Unsupported provider');
  requireEvidence(
    !options.requireOpenRouter || provider === 'openrouter',
    'OpenRouter receipts required. Scripted results are simulation only.',
  );
  const scope = provider === 'scripted' ? 'simulation' : 'openrouter-receipts';
  const rows = runs.flatMap((run) => run.rows);
  return {
    sourceCommit: first.match.sourceCommit,
    corpusSha256: first.match.corpusSha256,
    provider,
    scope,
    costBasis:
      provider === 'scripted'
        ? 'Simulated USD including failed attempts. Exclude from live model comparisons.'
        : 'Accounted USD including failed attempts. Live execution and billing need independent verification.',
    criticalFailures: rows
      .filter((row) => row.critical && !row.passed)
      .map(({ model, case: id, repeat, status }) => ({ model, case: id, repeat, status })),
    summaries: summarizeEvaluationCosts(models, first.cases, first.match.repeats, rows).map(
      (row) => ({ ...row, scope }),
    ),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals: directories } = parseArgs({
      allowPositionals: true,
      options: { help: { type: 'boolean' }, 'require-openrouter': { type: 'boolean' } },
    });
    if (values.help || directories.length === 0) {
      console.log(
        'Usage: pnpm exec tsx scripts/compare-model-evaluations.ts [--require-openrouter] RUN_DIRECTORY [RUN_DIRECTORY ...]',
      );
      process.exitCode = values.help ? 0 : 1;
    } else {
      const result = await compareModelEvaluationDirectories(directories, {
        requireOpenRouter: values['require-openrouter'] ?? false,
      });
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error('Comparison unavailable:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
