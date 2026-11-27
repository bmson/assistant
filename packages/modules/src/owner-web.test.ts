import { parseAssistantModules } from '@assistant/config/modules';
import { expect, it, vi } from 'vitest';
import { feedsModule, installOwnerWebModules } from './owner-web.js';

it('discovers and invokes the opted-in feed through the owner-web installation', async () => {
  const read = vi.fn(async () => ({ kind: 'inactive' }) as const);
  const modules = installOwnerWebModules({
    config: { ASSISTANT_MODULES: parseAssistantModules('feeds') },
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
  const modules = installOwnerWebModules({
    config: { ASSISTANT_MODULES: parseAssistantModules('minimal') },
    optedInFeed: { read },
  });
  expect(modules.installed).toEqual([]);
  expect(modules.exportsOf(feedsModule)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});
