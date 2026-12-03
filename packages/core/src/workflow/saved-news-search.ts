import {
  type SavedNewsSearchRead,
  type SavedNewsSearchRepository,
  savedNewsSearchOccurrence,
  type TaskLease,
} from '@assistant/persistence';
import type { DispatcherPort, ToolContextLike } from './executor/types.js';

export type SavedNewsSearchCoverage = 'inactive' | 'unavailable' | 'no-result' | 'read';

export function createScheduledNewsSearch(deps: {
  db: ToolContextLike['db'];
  dispatcher: DispatcherPort;
  repository: SavedNewsSearchRepository;
  ownerScope: (agentId: string) => Promise<string | null>;
  isTaskCurrent: (task: TaskLease) => Promise<boolean>;
}) {
  return async (task: TaskLease): Promise<SavedNewsSearchCoverage> => {
    const occurrence = savedNewsSearchOccurrence(task.trigger);
    if (
      !occurrence ||
      task.type !== 'scheduled' ||
      task.trust !== 'assistant' ||
      task.status !== 'running' ||
      !task.leaseToken ||
      task.parentTaskId ||
      occurrence.occurrenceId !== task.externalEventId
    )
      return 'inactive';

    const current = async () => {
      const [grant, scope, taskCurrent] = await Promise.all([
        deps.repository.readSavedNewsSearch(task.agentId, occurrence.scheduleId),
        deps.ownerScope(task.agentId),
        deps.isTaskCurrent(task),
      ]);
      return grant &&
        scope &&
        taskCurrent &&
        grant.ownerScope === scope &&
        grant.revision === occurrence.newsSearchRevision
        ? grant
        : null;
    };

    try {
      const grant = await current();
      if (!grant) return 'inactive';
      const { query, count, revision } = grant;
      const isCurrent = async () => {
        const latest = await current();
        return latest?.query === query && latest.count === count && latest.topic === grant.topic;
      };
      const common = { taskId: task.id, revision, query, count, isCurrent };
      const signal = AbortSignal.timeout(45_000);
      const dispatch = (
        authorization: SavedNewsSearchRead,
        args: Record<string, unknown>,
        step: number,
      ) =>
        deps.dispatcher.dispatch({
          task,
          step,
          modelToolCallId: `${task.id}:saved-news:${step}`,
          toolName: authorization.tool,
          args,
          ctx: {
            taskId: task.id,
            taskLeaseToken: task.leaseToken,
            agentId: task.agentId,
            trust: 'assistant',
            tainted: true,
            db: deps.db,
            now: () => new Date(),
            signal,
            log: async () => {},
            savedNewsSearchRead: authorization,
          },
          provenance: { model: 'saved-news-search', plannerVersion: 1, promptVersion: 1 },
        });

      const search = await dispatch({ ...common, tool: 'web.search' }, { query, count }, 1);
      if (!(await isCurrent())) return 'inactive';
      if (search.kind !== 'executed') return 'unavailable';
      const result = search.result as {
        query?: unknown;
        results?: Array<{ url?: unknown }>;
      } | null;
      if (result?.query !== query || !Array.isArray(result.results)) return 'unavailable';
      if (!result.results.length) return 'no-result';
      const url = result.results[0]?.url;
      if (typeof url !== 'string') return 'unavailable';
      const article = await dispatch(
        { ...common, tool: 'web.fetch', searchCallId: search.toolCallId, url },
        { url },
        2,
      );
      if (!(await isCurrent())) return 'inactive';
      if (article.kind !== 'executed') return 'unavailable';
      const page = article.result as { status?: number; text?: unknown } | null;
      return page &&
        typeof page.status === 'number' &&
        page.status >= 200 &&
        page.status < 300 &&
        typeof page.text === 'string' &&
        page.text.trim()
        ? 'read'
        : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
}
