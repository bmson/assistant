import { describe, expect, it } from 'vitest';
import {
  type CostApprovalDeps,
  CostApprovalRefusal,
  enableCostApprovals,
  type ServiceName,
} from './enable-cost-approvals.js';

const PROJECT = 'demo-project';
const REGION = 'us-west1';
const RELEASE = 'a'.repeat(40);
const INSTALLATION = 'demo-installation';
const OWNER = 'demo-owner';
const DATABASE = 'assistant-demo';
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const RUN = `https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}`;
const key = (id: string) => Buffer.from(id, 'utf8').toString('base64url');

type Env = {
  name: string;
  value?: string;
  valueSource?: { secretKeyRef: { secret: string; version: string } };
}[];

interface FakeService {
  serving: string;
  newest: string;
  updateTime: string;
  tags: { tag: string; revision: string }[];
  split?: boolean;
  revisions: Record<string, { env: Env; timeout: string }>;
}

function baseEnv(name: ServiceName, release: string): Env {
  const env: Env = [
    { name: 'GCP_PROJECT', value: PROJECT },
    { name: 'ASSISTANT_WORKSPACE_ID', value: INSTALLATION },
    { name: 'ASSISTANT_RELEASE_SOURCE_SHA', value: release },
    { name: 'ESTIMATED_COST_APPROVAL_ENABLED', value: 'false' },
    { name: 'ESTIMATED_COST_PROVIDER_SOURCE_JSON', value: '' },
  ];
  if (name === 'assistant-agent')
    env.push(
      { name: 'FIRESTORE_DATABASE_ID', value: DATABASE },
      { name: 'FIRESTORE_AGENT_ID', value: OWNER },
      {
        name: 'OPENROUTER_API_KEY',
        valueSource: { secretKeyRef: { secret: 'openrouter-api-key', version: 'latest' } },
      },
    );
  return env;
}

function fakeCloud(
  setup: {
    baseline?: boolean;
    secretState?: string;
    webRelease?: string;
    updatedMinutesAgo?: number;
    readyFails?: boolean;
  } = {},
) {
  const updated = new Date(NOW - (setup.updatedMinutesAgo ?? 120) * 60_000).toISOString();
  const service = (name: ServiceName, release: string, timeout: string): FakeService => ({
    serving: `${name}-00001`,
    newest: `${name}-00001`,
    updateTime: updated,
    tags: [],
    revisions: { [`${name}-00001`]: { env: baseEnv(name, release), timeout } },
  });
  const services: Record<ServiceName, FakeService> = {
    'assistant-agent': service('assistant-agent', RELEASE, '3600s'),
    'assistant-web': service('assistant-web', setup.webRelease ?? RELEASE, '300s'),
  };
  const calls: string[][] = [];
  const log: string[] = [];
  const revisionPath = (name: string, revision: string) =>
    `projects/${PROJECT}/locations/${REGION}/services/${name}/revisions/${revision}`;

  const deps: CostApprovalDeps = {
    async gcloud(args) {
      calls.push(args);
      const name = args[3] as ServiceName;
      const svc = services[name];
      const value = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
      if (args[2] === 'update') {
        const current = svc.revisions[svc.newest];
        if (!current) throw new Error('no revision');
        const env: Env = current.env.map((row) => structuredClone(row));
        const assignments = value('--update-env-vars');
        expect(assignments.startsWith('^|^')).toBe(true);
        for (const item of assignments.slice(3).split('|')) {
          const at = item.indexOf('=');
          const row = env.find((entry) => entry.name === item.slice(0, at));
          if (row) row.value = item.slice(at + 1);
          else env.push({ name: item.slice(0, at), value: item.slice(at + 1) });
        }
        if (args.includes('--update-secrets')) {
          const [envName, ref] = value('--update-secrets').split('=') as [string, string];
          const [secret, version] = ref.split(':') as [string, string];
          const row = env.find((entry) => entry.name === envName);
          if (row) row.valueSource = { secretKeyRef: { secret, version } };
        }
        const next = `${name}-0000${Object.keys(svc.revisions).length + 1}`;
        svc.revisions[next] = { env, timeout: current.timeout };
        if (!setup.readyFails) svc.newest = next;
        else svc.newest = svc.serving;
        return '';
      }
      if (args[2] === 'update-traffic') {
        const [revision, percent] = value('--to-revisions').split('=');
        expect(percent).toBe('100');
        svc.serving = revision ?? '';
        svc.updateTime = new Date(NOW).toISOString();
        return '';
      }
      throw new Error(`unexpected gcloud ${args.join(' ')}`);
    },
    async getJson(url) {
      for (const name of Object.keys(services) as ServiceName[]) {
        const svc = services[name];
        if (url === `${RUN}/services/${name}`)
          return {
            reconciling: false,
            updateTime: svc.updateTime,
            latestCreatedRevision: revisionPath(name, svc.newest),
            latestReadyRevision: revisionPath(name, svc.newest),
            trafficStatuses: [
              ...(svc.split
                ? [
                    { revision: svc.serving, percent: 90 },
                    { revision: `${name}-old`, percent: 10 },
                  ]
                : [{ revision: svc.serving, percent: 100 }]),
              ...svc.tags,
            ],
          };
        const prefix = `${RUN}/services/${name}/revisions/`;
        if (url.startsWith(prefix)) {
          const revision = svc.revisions[url.slice(prefix.length)];
          return revision
            ? { containers: [{ env: revision.env }], timeout: revision.timeout }
            : null;
        }
      }
      if (url.startsWith('https://secretmanager.googleapis.com/')) {
        expect(url).toMatch(
          new RegExp(`/projects/${PROJECT}/secrets/openrouter-api-key/versions/(latest|7)$`),
        );
        return {
          name: 'projects/123456789/secrets/openrouter-api-key/versions/7',
          state: setup.secretState ?? 'ENABLED',
        };
      }
      if (url.startsWith('https://firestore.googleapis.com/')) {
        expect(url).toContain(
          `/databases/${DATABASE}/documents/installations/${key(INSTALLATION)}/estimatedCostBaselines/${key(INSTALLATION)}?`,
        );
        return setup.baseline === false
          ? null
          : {
              fields: {
                installationId: { stringValue: INSTALLATION },
                ownerId: { stringValue: OWNER },
              },
            };
      }
      throw new Error(`unexpected GET ${url}`);
    },
    now: () => NOW,
    log: (line) => log.push(line),
  };
  const serving = (name: ServiceName) => {
    const svc = services[name];
    const revision = svc.revisions[svc.serving];
    if (!revision) throw new Error('no serving revision');
    return revision.env;
  };
  return { deps, calls, log, services, serving };
}

const options = { project: PROJECT, region: REGION, apply: false };
const literal = (env: Env, name: string) => env.find((row) => row.name === name)?.value;

describe('enableCostApprovals', () => {
  it('checks without changing anything unless asked to apply', async () => {
    const cloud = fakeCloud();
    await expect(enableCostApprovals(options, cloud.deps)).resolves.toBe('ready');
    expect(cloud.calls).toEqual([]);
    expect(cloud.log.join('\n')).toContain('OpenRouter key version 7, pinned');
    expect(cloud.log.at(-1)).toContain('--apply');
  });

  it('binds approvals to each serving build, pins the agent key, then moves traffic', async () => {
    const webRelease = 'b'.repeat(40);
    const cloud = fakeCloud({ webRelease });
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).resolves.toBe(
      'enabled',
    );
    expect(cloud.calls.map((args) => `${args[2]} ${args[3]}`)).toEqual([
      'update assistant-agent',
      'update-traffic assistant-agent',
      'update assistant-web',
      'update-traffic assistant-web',
    ]);
    for (const args of cloud.calls.filter((call) => call[2] === 'update')) {
      expect(args).toContain('--no-traffic');
      expect(args.slice(4, 8)).toEqual(['--project', PROJECT, '--region', REGION]);
    }
    expect(cloud.calls[0]).toContain('OPENROUTER_API_KEY=openrouter-api-key:7');
    expect(cloud.calls[2]).not.toContain('--update-secrets');

    const agent = cloud.serving('assistant-agent');
    expect(literal(agent, 'ESTIMATED_COST_APPROVAL_ENABLED')).toBe('true');
    expect(JSON.parse(literal(agent, 'ESTIMATED_COST_PROVIDER_SOURCE_JSON') ?? '')).toEqual({
      provider: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1',
      installationId: INSTALLATION,
      projectId: PROJECT,
      secretVersion: `projects/${PROJECT}/secrets/openrouter-api-key/versions/7`,
      sourceRelease: RELEASE,
    });
    expect(
      agent.find((row) => row.name === 'OPENROUTER_API_KEY')?.valueSource?.secretKeyRef.version,
    ).toBe('7');
    const web = cloud.serving('assistant-web');
    expect(literal(web, 'ESTIMATED_COST_APPROVAL_ENABLED')).toBe('true');
    expect(
      JSON.parse(literal(web, 'ESTIMATED_COST_PROVIDER_SOURCE_JSON') ?? '').sourceRelease,
    ).toBe(webRelease);
  });

  it('changes nothing once approvals are on for the serving builds', async () => {
    const cloud = fakeCloud();
    await enableCostApprovals({ ...options, apply: true }, cloud.deps);
    const before = cloud.calls.length;
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).resolves.toBe(
      'already-on',
    );
    expect(cloud.calls).toHaveLength(before);
  });

  it('finishes the remaining service after a partial run', async () => {
    const cloud = fakeCloud();
    const failing = cloud.deps.gcloud;
    cloud.deps.gcloud = async (args) => {
      if (args[3] === 'assistant-web') throw new Error('web update failed');
      return failing(args);
    };
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).rejects.toThrow(
      'web update failed',
    );
    cloud.deps.gcloud = failing;
    cloud.calls.length = 0;
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).resolves.toBe(
      'enabled',
    );
    expect(cloud.calls.map((args) => args[3])).toEqual(['assistant-web', 'assistant-web']);
  });

  it('waits until the previous version can no longer be finishing requests', async () => {
    const cloud = fakeCloud({ updatedMinutesAgo: 20 });
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).resolves.toBe(
      'draining',
    );
    expect(cloud.calls).toEqual([]);
    expect(cloud.log.join('\n')).toContain('2026-12-12T12:40:10.000Z');
  });

  it('refuses an installation that never completed spending-approval activation', async () => {
    const cloud = fakeCloud({ baseline: false });
    await expect(enableCostApprovals(options, cloud.deps)).rejects.toThrow(
      /never completed spending-approval activation/,
    );
  });

  it('refuses split traffic, a staged newer revision and a tagged old revision', async () => {
    const split = fakeCloud();
    split.services['assistant-web'].split = true;
    await expect(enableCostApprovals(options, split.deps)).rejects.toThrow(/splits its traffic/);

    const staged = fakeCloud();
    staged.services['assistant-agent'].newest = 'assistant-agent-00002';
    await expect(enableCostApprovals(options, staged.deps)).rejects.toThrow(/newer revision/);

    const tagged = fakeCloud();
    tagged.services['assistant-agent'].tags.push({
      tag: 'previous',
      revision: 'assistant-agent-old',
    });
    await expect(enableCostApprovals(options, tagged.deps)).rejects.toThrow(/through tag previous/);
  });

  it('refuses an unknown build and a disabled key version', async () => {
    const short = fakeCloud({ webRelease: 'abc123' });
    await expect(enableCostApprovals(options, short.deps)).rejects.toThrow(
      /does not record the full commit/,
    );
    const disabled = fakeCloud({ secretState: 'DISABLED' });
    await expect(enableCostApprovals(options, disabled.deps)).rejects.toBeInstanceOf(
      CostApprovalRefusal,
    );
  });

  it('keeps traffic on the serving revision when the new one is not ready', async () => {
    const cloud = fakeCloud({ readyFails: true });
    await expect(enableCostApprovals({ ...options, apply: true }, cloud.deps)).rejects.toThrow(
      /did not become ready/,
    );
    expect(cloud.calls.some((args) => args[2] === 'update-traffic')).toBe(false);
    expect(cloud.services['assistant-agent'].serving).toBe('assistant-agent-00001');
  });
});
