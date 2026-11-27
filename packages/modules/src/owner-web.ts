import type { AssistantComposition } from './compose.js';
import { feedsModule } from './feeds/module.js';
import { installModules } from './install.js';
import type { OwnerWebModuleContext } from './platform.js';

/** The server-only subset of the installation available to owner Settings. */
export function installOwnerWebModules(
  composition: AssistantComposition,
  context: Omit<OwnerWebModuleContext, 'role'>,
) {
  const ownerWebModules = composition.modules.filter((module) => 'createOwnerWeb' in module);
  return installModules(ownerWebModules, { ...context, role: 'owner-web' });
}

export { feedsModule };
