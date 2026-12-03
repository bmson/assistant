import { readBoundedJson } from '@assistant/application/http-body';
import { isModuleEnabled } from '@assistant/config/modules';
import {
  createPostgresNewsProfileRepository,
  createPostgresScheduleRepository,
} from '@assistant/db';
import {
  createFirestoreNewsProfileRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { feedsModule } from '@assistant/modules';
import {
  NEWS_BRIEFING_PATH,
  type NewsBriefingReader,
  type NewsBriefingRequest,
  newsBriefingRequest,
  newsBriefingResult,
  scheduledBriefingIdentity,
} from '@assistant/persistence';
import composition from '../../../assistant.config.js';
import type { AgentDeps } from './deps.js';

export function scheduledNewsReader(deps: AgentDeps): NewsBriefingReader | undefined {
  const { config } = deps;
  const secret = config.NEWS_BRIEFING_SERVICE_SECRET;
  const installed = () =>
    composition.modules.includes(feedsModule) && isModuleEnabled(config, 'feeds');
  if (
    secret.length < 32 ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.POSTGRES_SOURCE_WRITES_FENCED
  )
    return;
  let url: URL;
  try {
    url = new URL(NEWS_BRIEFING_PATH, config.WEB_URL);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username ||
      url.password
    )
      return;
  } catch {
    return;
  }
  const profiles = deps.firestoreStore
    ? createFirestoreNewsProfileRepository(deps.firestoreStore)
    : createPostgresNewsProfileRepository(deps.db);
  const schedules = deps.firestoreStore
    ? new FirestoreScheduleRepository(deps.firestoreStore)
    : createPostgresScheduleRepository(deps.db);
  async function read(input: NewsBriefingRequest) {
    const request = newsBriefingRequest.safeParse(input);
    if (!request.success) return null;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(request.data),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 200) return null;
      const body = await readBoundedJson(response, 16_384, 2000);
      const result = body.ok ? newsBriefingResult.safeParse(body.value) : null;
      if (
        !result?.success ||
        (input.source !== 'query' && !installed()) ||
        result.data.fence.source !== input.source ||
        Object.entries(request.data).some(
          ([key, value]) => result.data.fence[key as keyof typeof request.data] !== value,
        )
      )
        return null;
      return result.data;
    } catch {
      return null;
    }
  }

  return async (task) => {
    if (!scheduledBriefingIdentity(task) || !task.leaseToken) return null;
    const claim = {
      installationId: config.ASSISTANT_WORKSPACE_ID,
      agentId: task.agentId,
      taskId: task.id,
      leaseToken: task.leaseToken,
    };
    if (installed()) {
      const profile = await profiles.read(task.agentId).catch(() => null);
      if (profile?.sourceAuthority) {
        const feed = await read({ ...claim, revision: profile.revision });
        if (feed) return feed;
      }
    }
    const grant = await schedules.readSavedNewsSearch(task.agentId);
    return grant?.ownerScope && grant.briefingConsent?.enabled
      ? read({ ...claim, revision: grant.revision, source: 'query' })
      : null;
  };
}
