import { parseAssistantModules } from '@assistant/config/modules';
import { expect, it, vi } from 'vitest';
import composition from '../../../assistant.config.js';
import { feedsModule, installOwnerWebModules } from './owner-web.js';

it('discovers and invokes the opted-in feed through the owner-web installation', async () => {
  const read = vi.fn(async () => ({ kind: 'inactive' }) as const);
  const modules = installOwnerWebModules(composition, {
    config: { ASSISTANT_MODULES: parseAssistantModules('all') },
    optedInFeed: { read },
  });
  expect(modules.installed).toEqual(['feeds']);
  const reader = modules.exportsOf(feedsModule);
  if (!reader) throw new Error('Enabled feeds module has no registered reader.');
  expect(await reader.read('saved-fixture-revision')).toEqual({ kind: 'inactive' });
  expect(read).toHaveBeenCalledExactlyOnceWith('saved-fixture-revision');
  expect(modules.sweepSteps).toEqual([]);
  expect(modules.ticks).toEqual([]);
  expect(modules.channels).toEqual([]);
});

it('has no discoverable reader when feeds is disabled', () => {
  const read = vi.fn(async () => ({ kind: 'inactive' }) as const);
  const modules = installOwnerWebModules(composition, {
    config: { ASSISTANT_MODULES: parseAssistantModules('minimal') },
    optedInFeed: { read },
  });
  expect(modules.installed).toEqual([]);
  expect(modules.exportsOf(feedsModule)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it('has no discoverable reader when the installation omits feeds and runtime allows all', () => {
  const read = vi.fn(async () => ({ kind: 'inactive' }) as const);
  const withoutFeeds = { modules: composition.modules.filter((module) => module !== feedsModule) };
  const modules = installOwnerWebModules(withoutFeeds, {
    config: { ASSISTANT_MODULES: parseAssistantModules('all') },
    optedInFeed: { read },
  });
  expect(modules.installed).toEqual([]);
  expect(modules.exportsOf(feedsModule)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});
