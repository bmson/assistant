import type { BrowserPlan, Trust } from '@assistant/core';
import { BrowserPlanSchema, extractOwnerIntent, isBrowserJobPending } from '@assistant/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../registry.js';
import type { AssistantTool, ToolContext } from '../types.js';
import {
  AmbiguousBrowserJobLaunchError,
  type BrowserJobLaunchInput,
  CloudRunJobLauncher,
  registerBrowserTools,
} from './index.js';

afterEach(() => vi.restoreAllMocks());

function makeRegistry(
  overrides: {
    plan?: BrowserPlan;
    launch?: (input: BrowserJobLaunchInput) => Promise<{ executionName?: string }>;
  } = {},
) {
  const launches: BrowserJobLaunchInput[] = [];
  const registry = registerBrowserTools(new ToolRegistry(), {
    plan: async () =>
      overrides.plan ?? {
        goal: 'g',
        rung: 'headless',
        rationale: '',
        steps: [{ action: 'goto', url: 'https://example.test' }],
        useProfile: true,
        maxDurationSeconds: 180,
      },
    launcher: {
      launch: async (input) => {
        launches.push(input);
        return overrides.launch?.(input) ?? { executionName: 'exec-1' };
      },
    },
    callbackUrl: 'http://localhost:8787/webhooks/browser/callback',
  });
  return { registry, launches };
}

function ctx(trust: Trust = 'owner', overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    taskId: 'task-1',
    agentId: 'agent-1',
    trust,
    tainted: false,
    db: {} as ToolContext['db'],
    now: () => new Date('2026-07-16T12:00:00Z'),
    signal: new AbortController().signal,
    log: vi.fn(async () => {}),
    execution: {
      dbToolCallId: 'db-call-1',
      modelToolCallId: 'model-call-1',
      toolName: 'browser.execute',
    },
    stageBrowserJob: vi.fn(async () => {}),
    clearStagedBrowserJob: vi.fn(async () => {}),
    ...overrides,
  };
}

function tool(registry: ToolRegistry, name: string): AssistantTool {
  const registered = registry.get(name);
  if (!registered) throw new Error(`${name} not registered`);
  return registered.tool;
}

const readOnlyPlan: BrowserPlan = {
  goal: 'read the front page',
  rung: 'headless',
  rationale: '',
  steps: [
    { action: 'goto', url: 'https://news.ycombinator.com' },
    { action: 'extract', what: 'titles' },
  ],
  useProfile: false,
  maxDurationSeconds: 120,
};

const interactivePlan: BrowserPlan = {
  ...readOnlyPlan,
  steps: [...readOnlyPlan.steps, { action: 'type', selector: '#q', text: 'flights' }],
};

describe('browser.execute risk tiers', () => {
  it('autonomously runs only read-only plans without a signed-in profile', () => {
    const { registry } = makeRegistry();
    const risk = tool(registry, 'browser.execute').risk as (
      args: unknown,
      c: ToolContext,
    ) => string;
    expect(risk({ plan: readOnlyPlan }, ctx())).toBe('autonomous');
    expect(risk({ plan: interactivePlan }, ctx())).toBe('approval');
    expect(risk({ plan: { ...readOnlyPlan, useProfile: true } }, ctx())).toBe('approval');
  });

  it('is stripped from untrusted-trigger registries and never blanket-allowable', () => {
    const { registry } = makeRegistry();
    const untrusted = registry.toolsForTask('unknown').map((t) => t.name);
    expect(untrusted).not.toContain('browser.execute');
    expect(registry.get('browser.execute')?.flags.blanketAllowIneligible).toBe(true);
  });

  it('approval summary names the goal, hosts, interactive actions, and upload path', () => {
    const { registry } = makeRegistry();
    const summary = tool(registry, 'browser.execute').approvalSummary?.({
      plan: {
        ...interactivePlan,
        steps: [
          ...interactivePlan.steps,
          {
            action: 'upload',
            selector: 'input[type=file]',
            workspacePath: 'browser/attachments/resume.pdf',
          },
        ],
      },
    });
    expect(summary).toContain('read the front page');
    expect(summary).toContain('news.ycombinator.com');
    expect(summary).toContain('type');
    expect(summary).toContain('browser/attachments/resume.pdf');
  });
});

describe('one application per approval', () => {
  const goto = { action: 'goto', url: 'https://careers.example.test/jobs/12' } as const;
  const click = { action: 'click', selector: 'button[type=submit]' } as const;
  const plan: BrowserPlan = {
    ...interactivePlan,
    goal: 'Apply for the engineer role',
    steps: [
      goto,
      { action: 'type', selector: '#name', text: 'Taylor' },
      click,
      { action: 'extract', what: 'Confirmation receipt' },
    ],
  };

  it('keeps one reviewed form and its receipt valid', () => {
    expect(BrowserPlanSchema.parse(plan)).toEqual(plan);
    expect(
      BrowserPlanSchema.safeParse({
        ...plan,
        goal: 'Review a fictional application',
        steps: [goto, click, click],
      }).success,
    ).toBe(false);
    const { registry } = makeRegistry();
    const risk = tool(registry, 'browser.execute').risk as (
      input: unknown,
      context: ToolContext,
    ) => string;
    expect(risk({ plan }, ctx())).toBe('approval');
    expect(BrowserPlanSchema.safeParse({ ...plan, steps: [goto, goto] }).success).toBe(true);
    expect(
      BrowserPlanSchema.safeParse({
        ...plan,
        goal: 'Adjust the chart',
        steps: [goto, click, click],
      }).success,
    ).toBe(true);
  });

  it.each([
    [goto, click, click],
    [goto, click, { action: 'press', key: 'Enter' }],
    [
      goto,
      { action: 'press', key: 'Enter' },
      { action: 'type', selector: '#next', text: 'Taylor' },
    ],
    [goto, { ...goto, url: 'https://careers.example.test/jobs/22' }, click],
  ])('rejects bundled application actions before approval', (...steps) => {
    expect(BrowserPlanSchema.safeParse({ ...plan, steps }).success).toBe(false);
  });

  it.each([
    { action: 'click', selector: 'text=Apply to all selected jobs' },
    { action: 'click', selector: 'text=Apply to both open positions' },
    { action: 'click', selector: 'text=Apply to all 3 jobs' },
    { action: 'press', key: 'Enter', note: 'Submit all 3 selected job applications' },
    { action: 'click', selector: '#apply-for-both-job-openings' },
    { action: 'press', key: 'Enter', note: 'Submit both applications' },
    { action: 'click', selector: '#submit-four-job-applications' },
    { action: 'click', selector: '[aria-label="Apply for 3 positions"]' },
  ] as const)('refuses an explicit bulk action even with one activation: %o', async (step) => {
    const bulk = { ...plan, goal: 'Complete the steps', steps: [goto, step] };
    expect(BrowserPlanSchema.safeParse(bulk).success).toBe(false);
    const { registry, launches } = makeRegistry();
    const context = ctx();
    await expect(
      tool(registry, 'browser.execute').execute({ plan: bulk }, context),
    ).rejects.toThrow('separate approval');
    expect(context.stageBrowserJob).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
  });

  it('distinguishes applying filters and reading multiple postings from applying to them', () => {
    const filter = { action: 'click', selector: 'text=Apply all filters' };
    expect(BrowserPlanSchema.safeParse({ ...plan, steps: [goto, filter] }).success).toBe(true);
    const bulk = { ...plan, goal: 'Apply to both roles', steps: [goto, click] };
    expect(BrowserPlanSchema.safeParse(bulk).success).toBe(false);
    expect(BrowserPlanSchema.safeParse({ ...bulk, steps: [goto, goto] }).success).toBe(true);
  });

  it('uses the owner request even when the plan goal omits the application', async () => {
    const { registry, launches } = makeRegistry();
    const context = ctx('owner', {
      ownerIntent: extractOwnerIntent({
        trust: 'owner',
        text: 'Apply to both roles for me.',
      }),
    });
    await expect(
      tool(registry, 'browser.execute').execute(
        {
          plan: { ...plan, goal: 'Complete the steps', steps: [goto, click, click] },
        },
        context,
      ),
    ).rejects.toThrow('separate approval');
    expect(context.stageBrowserJob).not.toHaveBeenCalled();
    expect(launches).toHaveLength(0);
  });
});

describe('browser.execute launch', () => {
  it('launches the job and returns the pending sentinel with a timeout after the plan budget', async () => {
    const { registry, launches } = makeRegistry();
    const context = ctx();
    const result = await tool(registry, 'browser.execute').execute({ plan: readOnlyPlan }, context);
    expect(isBrowserJobPending(result)).toBe(true);
    const pending = result as { callbackToken: string; timeoutAt: string };
    expect(pending.callbackToken).toMatch(/^[0-9a-f]{48}$/);
    // 120s plan budget + 120s buffer
    expect(new Date(pending.timeoutAt).toISOString()).toBe('2026-07-16T12:04:00.000Z');
    expect(launches).toHaveLength(1);
    expect(launches[0]?.plan.goal).toBe('read the front page');
    expect(launches[0]?.callbackUrl).toBe('http://localhost:8787/webhooks/browser/callback');
    expect(context.stageBrowserJob).toHaveBeenCalledWith(
      expect.objectContaining({
        dbToolCallId: 'db-call-1',
        modelToolCallId: 'model-call-1',
        pending: expect.objectContaining({ callbackToken: pending.callbackToken }),
      }),
    );
  });

  it('durably stages the token before launch and keeps it on an ambiguous response', async () => {
    const order: string[] = [];
    const { registry, launches } = makeRegistry({
      launch: async () => {
        order.push('launch');
        throw new AmbiguousBrowserJobLaunchError('response timed out');
      },
    });
    const clear = vi.fn(async () => {});
    const context = ctx('owner', {
      stageBrowserJob: async () => {
        order.push('stage');
      },
      clearStagedBrowserJob: clear,
    });

    const result = await tool(registry, 'browser.execute').execute({ plan: readOnlyPlan }, context);
    expect(order).toEqual(['stage', 'launch']);
    expect(launches).toHaveLength(1);
    expect(isBrowserJobPending(result)).toBe(true);
    expect(clear).not.toHaveBeenCalled();
  });

  it('clears a staged intent after a definitive launch rejection', async () => {
    const { registry } = makeRegistry({
      launch: async () => {
        throw new Error('permission denied');
      },
    });
    const clear = vi.fn(async () => {});
    const context = ctx('owner', { clearStagedBrowserJob: clear });

    await expect(
      tool(registry, 'browser.execute').execute({ plan: readOnlyPlan }, context),
    ).rejects.toThrow(/permission denied/);
    expect(clear).toHaveBeenCalledOnce();
  });

  it('rejects fetch-rung plans and plans without a goto', async () => {
    const { registry } = makeRegistry();
    const execute = tool(registry, 'browser.execute').execute;
    await expect(execute({ plan: { ...readOnlyPlan, rung: 'fetch' } }, ctx())).rejects.toThrow(
      /web\.fetch/,
    );
    await expect(
      execute({ plan: { ...readOnlyPlan, steps: [{ action: 'extract' }] } }, ctx()),
    ).rejects.toThrow(/goto/);
  });
});

describe('CloudRunJobLauncher ambiguity', () => {
  it('marks a transport failure after token acquisition as an ambiguous launch', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'test-token' }), { status: 200 }),
      )
      .mockRejectedValueOnce(new TypeError('socket closed after upload'));
    const launcher = new CloudRunJobLauncher({
      project: 'test-project',
      location: 'us-central1',
      jobName: 'browser',
      storage: { driver: 'gcs', bucket: 'workspace' },
    });

    await expect(
      launcher.launch({
        taskId: 'task-1',
        plan: readOnlyPlan,
        callbackUrl: 'https://agent.test/webhooks/browser/callback',
        callbackToken: 'token',
      }),
    ).rejects.toBeInstanceOf(AmbiguousBrowserJobLaunchError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('browser.plan', () => {
  it('returns a fetch suggestion for cheap rungs without a browser plan', async () => {
    const { registry } = makeRegistry({
      plan: {
        goal: 'g',
        rung: 'fetch',
        rationale: 'static page',
        fetchSuggestion: 'https://example.test/data',
        steps: [],
        useProfile: false,
        maxDurationSeconds: 60,
      },
    });
    const result = (await tool(registry, 'browser.plan').execute(
      { goal: 'get the data', context: '' },
      ctx(),
    )) as { browserNeeded: boolean; fetchSuggestion?: string };
    expect(result.browserNeeded).toBe(false);
    expect(result.fetchSuggestion).toBe('https://example.test/data');
  });

  it('returns the full plan for headless rungs', async () => {
    const { registry } = makeRegistry();
    const result = (await tool(registry, 'browser.plan').execute(
      { goal: 'read the page', context: '' },
      ctx(),
    )) as { browserNeeded: boolean; plan?: BrowserPlan };
    expect(result.browserNeeded).toBe(true);
    expect(result.plan?.steps.length).toBeGreaterThan(0);
  });
});
