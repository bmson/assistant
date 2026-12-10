import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import {
  expireStaleApprovals,
  expireStaleSuggestions,
  findDueTasks,
  resumeResolvedApprovalTasks,
} from '@assistant/core';
import {
  createPostgresWeeklySignalCollection,
  resumePostgresBudgetWakes,
  updatePostgresDefaultPulseCadence,
} from '@assistant/db';
import { CALENDAR_DIGEST_PULSE_SCHEDULE } from '@assistant/persistence';
import { type AgentDeps, agentServices } from './deps.js';
import { advanceDeviceWakeBrief } from './device-sleep-briefing.js';
import { executorDeps } from './executor-deps.js';
import { configuredLeaveTripWake } from './leave-trip-wake.js';
import {
  acknowledgePostgresSweepRecovery,
  recordPostgresSweepHeartbeat,
} from './sweep-heartbeat.js';
import { publishPostgresSweepRecovery } from './sweep-recovery.js';

/** Shared by the local poller and HTTP scheduler; owner reads cannot abort independent maintenance. */
export async function runPostgresSweep(
  deps: AgentDeps,
  options: { notifyDueTasks?: boolean; clock?: () => Date } = {},
) {
  const clock = options.clock ?? (() => new Date());
  const startedAt = clock();
  const {
    backfillMessageEmbeddings,
    emitBudgetNotices,
    getAgent,
    getQueueNotifier,
    purgeAgedHistory,
    purgeExpired,
    renotifyStalledApprovals,
    renotifyStalledAttention,
    repairMissionReports,
    runDueSchedules,
  } = await import('@assistant/core');

  // Each step is independent maintenance; one failing must not starve the rest
  // (a single bad schedule row used to 500 the whole endpoint and stall every
  // later reaper). Wrap each in its own guard and report what ran.
  const failedSteps: string[] = [];
  const skippedSteps: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      failedSteps.push(name);
      console.error(`sweep step failed: ${name}`, err);
      return fallback;
    }
  };

  if (deps.config.QUEUE_DRIVER === 'cloudtasks') {
    await step('dispatchLeaveTripWake', async () => configuredLeaveTripWake(deps, clock)?.(), null);
  }

  await step(
    'expireWeeklySignalEvidence',
    () => createPostgresWeeklySignalCollection(deps.db).prune(clock()),
    0,
  );
  const woken = await step(
    'expireStaleApprovals',
    () => expireStaleApprovals(deps.db),
    [] as string[],
  );
  const expiredSuggestions = await step(
    'expireStaleSuggestions',
    () => expireStaleSuggestions(deps.db),
    0,
  );
  const resumedApprovalTasks = await step(
    'resumeResolvedApprovalTasks',
    () => resumeResolvedApprovalTasks(deps.db),
    [] as string[],
  );
  const renotifiedApprovals = await step(
    'renotifyStalledApprovals',
    () => renotifyStalledApprovals(deps.db, executorDeps(deps).notifyApproval),
    0,
  );
  const renotifiedAttention = await step(
    'renotifyStalledAttention',
    () => renotifyStalledAttention(deps.db, executorDeps(deps).notifyOwner),
    0,
  );
  // Guarded like every other step: this one read used to sit outside the
  // guards, so a single database blip threw the WHOLE sweep — including
  // purgeExpired below, which is what releases held cost reservations. A
  // minute-by-minute sweep that dies on a blip turns a transient fault into a
  // tightening budget.
  const agent = await step('getAgent', () => getAgent(deps.db), null);
  const missionReportsRepaired = agent
    ? await step(
        'repairMissionReports',
        () => repairMissionReports({ ...executorDeps(deps), agentId: agent.id }, 20),
        0,
      )
    : 0;
  if (!agent) skippedSteps.push('repairMissionReports', 'runDueSchedules', 'emitBudgetNotices');
  if (agent && calendarChangeDigestEnabled(deps.config)) {
    await step(
      'updateDefaultPulseCadence',
      async () => {
        const { nextRun } = await import('@assistant/core/workflow/schedules');
        return updatePostgresDefaultPulseCadence(
          deps.db,
          agent.id,
          nextRun(CALENDAR_DIGEST_PULSE_SCHEDULE.cron, agent.timezone, clock()),
        );
      },
      undefined,
    );
  }
  if (agent)
    await step(
      'advanceDeviceWakeBrief',
      () => advanceDeviceWakeBrief(deps, deps.db, agent, startedAt),
      false,
    );
  const fired = agent
    ? await step(
        'runDueSchedules',
        () => runDueSchedules(deps.db, agent.timezone, { now: startedAt }),
        [] as Awaited<ReturnType<typeof runDueSchedules>>,
      )
    : [];
  const budgetNotices = agent
    ? await step('emitBudgetNotices', () => emitBudgetNotices(deps.db, agent.id), [] as string[])
    : [];
  const capChangeWakes = await step(
    'resumeBudgetCapWakes',
    async () => (await resumePostgresBudgetWakes(deps.db)).length,
    0,
  );
  const due = options.notifyDueTasks
    ? await step(
        'findDueTasks',
        () => findDueTasks(deps.db, 50),
        [] as Awaited<ReturnType<typeof findDueTasks>>,
      )
    : [];
  let dueTasksNotified = 0;
  for (const task of due) {
    const accepted = await step(
      `notifyDueTask:${task.id}`,
      async () => {
        getQueueNotifier().notify(task.id, task.queueGeneration);
        return true;
      },
      false,
    );
    if (accepted) dueTasksNotified++;
  }
  const embedded = await step(
    'backfillMessageEmbeddings',
    () => backfillMessageEmbeddings(deps.db, deps.router),
    0,
  );
  const purged = await step(
    'purgeExpired',
    () => purgeExpired(deps.db),
    null as Awaited<ReturnType<typeof purgeExpired>> | null,
  );
  const aged = await step(
    'purgeAgedHistory',
    () => purgeAgedHistory(deps.db),
    null as Awaited<ReturnType<typeof purgeAgedHistory>> | null,
  );
  // Module-declared sweep steps, in composition order, with the same per-step
  // failure isolation as the platform's own.
  const moduleSteps: Record<string, number> = {};
  for (const sweepStep of deps.modules.sweepSteps) {
    moduleSteps[sweepStep.reportKey ?? sweepStep.name] = await step(
      sweepStep.name,
      () => sweepStep.run(agentServices(deps)),
      0,
    );
  }
  const recovery = await step(
    'recordSweepHeartbeat',
    () => recordPostgresSweepHeartbeat(deps.db, startedAt, clock(), failedSteps, skippedSteps),
    undefined,
  );
  if (recovery && !failedSteps.length && !skippedSteps.length) {
    await step(
      'publishSweepRecovery',
      async () => {
        const notice = await publishPostgresSweepRecovery(deps.db, recovery, clock());
        if (notice.status === 'persisted') {
          await agentServices(deps).ownerNotifier.notifyOwner({
            text: 'Scheduled checks resumed. Your catch-up is ready in chat.',
            conversationId: notice.conversationId,
            urgency: 'ambient',
            deliveryKey: `sweep-recovery:${recovery.fromMs}`,
          });
        }
        await acknowledgePostgresSweepRecovery(deps.db, recovery);
        return Number(notice.status === 'persisted');
      },
      0,
    );
  }
  return {
    expiredApprovalsWoke: woken.length,
    expiredSuggestions,
    resumedApprovalTasks: resumedApprovalTasks.length,
    renotifiedApprovals,
    renotifiedAttention,
    missionReportsRepaired,
    schedulesFired: fired.length,
    dueTasksNotified,
    capChangeWakes,
    messagesEmbedded: embedded,
    budgetNotices: budgetNotices.length,
    ...moduleSteps,
    purged,
    aged,
    failedSteps,
    skippedSteps,
  };
}
