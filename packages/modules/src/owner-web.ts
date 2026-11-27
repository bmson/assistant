import { feedsModule } from './feeds/module.js';
import { installModules } from './install.js';
import type { OwnerWebModuleContext } from './platform.js';

/** The server-only subset of the installation available to owner Settings. */
export function installOwnerWebModules(context: Omit<OwnerWebModuleContext, 'role'>) {
  return installModules([feedsModule], { ...context, role: 'owner-web' });
}

export { feedsModule };
