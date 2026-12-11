import { defineModule } from '../platform.js';
import { feedsMeta } from './meta.js';

export const feedsModule = defineModule({
  meta: feedsMeta,
  createOwnerWeb: ({ optedInFeed }) => ({ exports: optedInFeed }),
});
