/**
 * Turn spending approvals back on after a release.
 *
 * The approval setting names the exact build it was reviewed for, so a release
 * starts the new build with it off (infra/gcp/release-staged-services.sh). Run
 * this once the release serves alone and the previous version's requests have
 * drained. For each service it binds the setting to the build now serving,
 * pins the OpenRouter key version that spend is attributed to, starts a
 * revision with approvals on, and moves traffic to it once it is ready.
 *
 *   GCP_PROJECT=<project> pnpm cost-approvals:enable          # checks only
 *   GCP_PROJECT=<project> pnpm cost-approvals:enable --apply  # makes the change
 *
 * It changes nothing when the installation never completed spending-approval
 * activation (no baseline), when traffic is split or a newer revision is
 * staged, or when the serving build is unknown. Uses your gcloud sign-in.
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseEstimatedCostRuntimeProviderSource } from '@assistant/persistence';

export const SERVICES = ['assistant-agent', 'assistant-web'] as const;
export type ServiceName = (typeof SERVICES)[number];

/** Requests on the previous revision may run for its full timeout. */
const DRAIN_GRACE_SECONDS = 10;
const MIN_DRAIN_SECONDS = 600;
const ENABLED = 'ESTIMATED_COST_APPROVAL_ENABLED';
const SOURCE = 'ESTIMATED_COST_PROVIDER_SOURCE_JSON';
const PROVIDER_KEY = 'OPENROUTER_API_KEY';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface CostApprovalDeps {
  /** Run gcloud with these arguments and resolve to its stdout. */
  gcloud(args: string[]): Promise<string>;
  /** GET a Google API resource with the caller's credentials; null when absent. */
  getJson(url: string): Promise<unknown>;
  now(): number;
  log(line: string): void;
}

export interface CostApprovalOptions {
  project: string;
  region: string;
  apply: boolean;
}

export type CostApprovalOutcome = 'enabled' | 'already-on' | 'ready' | 'draining';

/** Something is not in a state where turning approvals on is safe. */
export class CostApprovalRefusal extends Error {}

interface EnvEntry {
  name?: unknown;
  value?: unknown;
  valueSource?: { secretKeyRef?: { secret?: unknown; version?: unknown } };
}

interface ServingState {
  name: ServiceName;
  revision: string;
  updatedAt: number;
  timeoutSeconds: number;
  env: EnvEntry[];
}

interface Plan {
  service: ServingState;
  sourceRelease: string;
  manifest: string;
  pinSecret?: string;
}

function refuse(message: string): never {
  throw new CostApprovalRefusal(message);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse(`${what} was not found.`);
  return value as Record<string, unknown>;
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
    : [];
}

function shortName(resource: unknown): string {
  return typeof resource === 'string' ? (resource.split('/').at(-1) ?? '') : '';
}

function literal(env: EnvEntry[], name: string): string | undefined {
  const entry = env.find((row) => row.name === name);
  return entry && typeof entry.value === 'string' && !entry.valueSource ? entry.value : undefined;
}

function seconds(duration: unknown): number {
  const match = typeof duration === 'string' ? /^(\d+)(?:\.\d+)?s$/.exec(duration) : null;
  return match ? Number(match[1]) : Number.NaN;
}

/** Firestore document ids as `packages/firestore` writes them. */
function documentKey(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url');
}

async function readServing(
  deps: CostApprovalDeps,
  base: string,
  name: ServiceName,
): Promise<ServingState> {
  const service = record(await deps.getJson(`${base}/services/${name}`), name);
  if (service.reconciling === true) refuse(`${name} is still changing. Wait until it settles.`);
  const statuses = rows(service.trafficStatuses);
  const serving = statuses.filter((row) => Number(row.percent ?? 0) > 0);
  const revision = typeof serving[0]?.revision === 'string' ? serving[0].revision : '';
  if (serving.length !== 1 || Number(serving[0]?.percent) !== 100 || !revision)
    refuse(`${name} splits its traffic. Finish or roll back the release first.`);
  const newest = shortName(service.latestCreatedRevision);
  if (shortName(service.latestReadyRevision) !== revision || newest !== revision)
    refuse(
      `${name} has a newer revision (${newest}) than the one serving (${revision}). Finish or roll back that release first.`,
    );
  for (const row of statuses)
    if (row.tag && row.revision !== revision)
      refuse(
        `${name} still exposes revision ${String(row.revision)} through tag ${String(row.tag)}. Remove the tag first.`,
      );
  const updatedAt = Date.parse(String(service.updateTime ?? ''));
  if (!Number.isFinite(updatedAt)) refuse(`${name} reports no update time.`);
  const detail = record(
    await deps.getJson(`${base}/services/${name}/revisions/${revision}`),
    `${name} revision ${revision}`,
  );
  const container = rows(detail.containers)[0];
  const timeoutSeconds = seconds(detail.timeout);
  if (!container || !Number.isFinite(timeoutSeconds))
    refuse(`${name} revision ${revision} has no container or request timeout.`);
  return {
    name,
    revision,
    updatedAt,
    timeoutSeconds,
    env: rows(container.env) as EnvEntry[],
  };
}

async function providerSecret(
  deps: CostApprovalDeps,
  project: string,
  agent: ServingState,
): Promise<{ secret: string; version: string; pinned: boolean }> {
  const ref = agent.env.find((row) => row.name === PROVIDER_KEY)?.valueSource?.secretKeyRef;
  const secret = shortName(ref?.secret);
  const requested = typeof ref?.version === 'string' ? ref.version : '';
  if (!/^[a-zA-Z0-9_-]+$/.test(secret) || !requested)
    refuse(`assistant-agent does not read ${PROVIDER_KEY} from Secret Manager.`);
  const version = record(
    await deps.getJson(
      `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secret}/versions/${requested}`,
    ),
    `Secret ${secret} version ${requested}`,
  );
  const number = shortName(version.name);
  if (!/^[1-9][0-9]*$/.test(number) || version.state !== 'ENABLED')
    refuse(`Secret ${secret} version ${requested} is not an enabled numbered version.`);
  return { secret, version: number, pinned: requested === number };
}

async function requireBaseline(
  deps: CostApprovalDeps,
  project: string,
  agent: ServingState,
  installationId: string,
): Promise<void> {
  const database = literal(agent.env, 'FIRESTORE_DATABASE_ID') ?? '';
  const ownerId = literal(agent.env, 'FIRESTORE_AGENT_ID') ?? '';
  if (!/^\(default\)$|^[a-z][a-z0-9-]{2,61}[a-z0-9]$/.test(database) || !ownerId)
    refuse('assistant-agent does not name its Firestore database and owner.');
  const key = documentKey(installationId);
  const baseline = await deps.getJson(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/${database}/documents/installations/${key}/estimatedCostBaselines/${key}?mask.fieldPaths=installationId&mask.fieldPaths=ownerId`,
  );
  const fields = (baseline as { fields?: Record<string, { stringValue?: unknown }> } | null)
    ?.fields;
  if (
    fields?.installationId?.stringValue !== installationId ||
    fields?.ownerId?.stringValue !== ownerId
  )
    refuse(
      'This installation never completed spending-approval activation (it has no spending baseline), so approvals cannot be turned on here.',
    );
}

function sameManifest(raw: string | undefined, expected: string, scope: Scope): boolean {
  if (!raw) return false;
  try {
    const current = parseEstimatedCostRuntimeProviderSource(raw, scope);
    const wanted = parseEstimatedCostRuntimeProviderSource(expected, scope);
    return current?.secretVersion === wanted?.secretVersion;
  } catch {
    return false;
  }
}

interface Scope {
  installationId: string;
  projectId: string;
  sourceRelease: string;
}

function envArgument(manifest: string): string {
  if (manifest.includes('|')) refuse('The provider manifest cannot be passed to gcloud.');
  return `^|^${ENABLED}=true|${SOURCE}=${manifest}`;
}

async function switchOn(
  deps: CostApprovalDeps,
  options: CostApprovalOptions,
  base: string,
  plan: Plan,
): Promise<void> {
  const { name, revision } = plan.service;
  const where = ['--project', options.project, '--region', options.region];
  deps.log(`${name}: starting a revision with approvals on…`);
  await deps.gcloud([
    'run',
    'services',
    'update',
    name,
    ...where,
    '--no-traffic',
    '--update-env-vars',
    envArgument(plan.manifest),
    ...(plan.pinSecret ? ['--update-secrets', plan.pinSecret] : []),
    '--quiet',
  ]);
  const service = record(await deps.getJson(`${base}/services/${name}`), name);
  const candidate = shortName(service.latestCreatedRevision);
  if (!candidate || candidate === revision || shortName(service.latestReadyRevision) !== candidate)
    refuse(`${name}: the new revision did not become ready. Traffic still goes to ${revision}.`);
  const detail = record(
    await deps.getJson(`${base}/services/${name}/revisions/${candidate}`),
    `${name} revision ${candidate}`,
  );
  const env = rows(rows(detail.containers)[0]?.env) as EnvEntry[];
  if (literal(env, ENABLED) !== 'true' || literal(env, SOURCE) !== plan.manifest)
    refuse(
      `${name}: revision ${candidate} does not carry the new setting. Traffic still goes to ${revision}.`,
    );
  deps.log(`${name}: moving traffic to ${candidate}…`);
  await deps.gcloud([
    'run',
    'services',
    'update-traffic',
    name,
    ...where,
    '--to-revisions',
    `${candidate}=100`,
    '--quiet',
  ]);
  const after = await readServing(deps, base, name);
  if (after.revision !== candidate)
    refuse(`${name}: traffic did not move to ${candidate}. Check the service before retrying.`);
  deps.log(`${name}: approvals on, serving ${candidate}.`);
}

export async function enableCostApprovals(
  options: CostApprovalOptions,
  deps: CostApprovalDeps,
): Promise<CostApprovalOutcome> {
  const { project, region } = options;
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) refuse('Set GCP_PROJECT to the project id.');
  if (!/^[a-z]+-[a-z]+[0-9]+$/.test(region)) refuse('Set GCP_REGION to a Cloud Run region.');
  const base = `https://run.googleapis.com/v2/projects/${project}/locations/${region}`;
  const services: ServingState[] = [];
  for (const name of SERVICES) services.push(await readServing(deps, base, name));
  const [agent] = services as [ServingState, ServingState];

  const installationId = literal(agent.env, 'ASSISTANT_WORKSPACE_ID') ?? '';
  for (const service of services) {
    if (literal(service.env, 'GCP_PROJECT') !== project)
      refuse(`${service.name} does not run in ${project}.`);
    if (!installationId || literal(service.env, 'ASSISTANT_WORKSPACE_ID') !== installationId)
      refuse('assistant-agent and assistant-web name different installations.');
  }
  await requireBaseline(deps, project, agent, installationId);
  const key = await providerSecret(deps, project, agent);
  const secretVersion = `projects/${project}/secrets/${key.secret}/versions/${key.version}`;

  const plans: Plan[] = [];
  for (const service of services) {
    const sourceRelease = literal(service.env, 'ASSISTANT_RELEASE_SOURCE_SHA') ?? '';
    if (!SHA.test(sourceRelease))
      refuse(`${service.name} does not record the full commit it was released from.`);
    const scope = { installationId, projectId: project, sourceRelease };
    const manifest = JSON.stringify({
      provider: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1',
      installationId,
      projectId: project,
      secretVersion,
      sourceRelease,
    });
    parseEstimatedCostRuntimeProviderSource(manifest, scope);
    const pinSecret =
      service.name === 'assistant-agent' && !key.pinned
        ? `${PROVIDER_KEY}=${key.secret}:${key.version}`
        : undefined;
    const on =
      literal(service.env, ENABLED) === 'true' &&
      sameManifest(literal(service.env, SOURCE), manifest, scope) &&
      !pinSecret;
    if (on) {
      deps.log(`${service.name}: approvals already on for ${sourceRelease.slice(0, 12)}.`);
      continue;
    }
    plans.push({ service, sourceRelease, manifest, ...(pinSecret ? { pinSecret } : {}) });
  }
  if (!plans.length) return 'already-on';

  let waitUntil = 0;
  for (const { service } of plans) {
    const drain = Math.max(service.timeoutSeconds + DRAIN_GRACE_SECONDS, MIN_DRAIN_SECONDS);
    const drainedAt = service.updatedAt + drain * 1000;
    if (drainedAt > deps.now()) {
      waitUntil = Math.max(waitUntil, drainedAt);
      deps.log(
        `${service.name}: the previous version may still be finishing requests (timeout ${service.timeoutSeconds}s) until ${new Date(drainedAt).toISOString()}.`,
      );
    }
  }
  if (waitUntil) {
    deps.log(`Nothing changed. Run this again after ${new Date(waitUntil).toISOString()}.`);
    return 'draining';
  }

  for (const plan of plans)
    deps.log(
      `${plan.service.name}: turn approvals on for ${plan.sourceRelease.slice(0, 12)} (serving ${plan.service.revision}), OpenRouter key version ${key.version}${plan.pinSecret ? ', pinned' : ''}.`,
    );
  if (!options.apply) {
    deps.log('Checks passed. Nothing changed. Run again with --apply to turn approvals on.');
    return 'ready';
  }
  for (const plan of plans) await switchOn(deps, options, base, plan);
  return 'enabled';
}

const run = promisify(execFile);

async function gcloud(args: string[]): Promise<string> {
  const { stdout } = await run('gcloud', args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  try {
    if (args.some((arg) => arg !== '--apply'))
      refuse('Usage: pnpm cost-approvals:enable [--apply]');
    const project = process.env.GCP_PROJECT ?? '';
    const token = (await gcloud(['auth', 'print-access-token'])).trim();
    const deps: CostApprovalDeps = {
      gcloud,
      async getJson(url) {
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${token}`, 'x-goog-user-project': project },
        });
        if (response.status === 404) return null;
        if (!response.ok)
          refuse(`Google Cloud answered ${response.status} for ${new URL(url).host}.`);
        return response.json();
      },
      now: () => Date.now(),
      log: (line) => console.log(line),
    };
    const outcome = await enableCostApprovals(
      { project, region: process.env.GCP_REGION ?? 'us-west1', apply },
      deps,
    );
    process.exitCode = outcome === 'draining' ? 3 : 0;
  } catch (error) {
    console.error(
      error instanceof CostApprovalRefusal
        ? `Nothing changed: ${error.message}`
        : `Stopped: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
