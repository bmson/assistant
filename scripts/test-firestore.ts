import { spawn } from 'node:child_process';
import { parseShard, shardFiles } from './firestore-shards.js';
import { allocateTestTarget, isolatedTestEnvironment } from './test-target.js';

/**
 * Emulator-only Firestore suite with its own disposable PostgreSQL database.
 * `--shard=<index>/<count>` runs one CI shard (scripts/firestore-shards.ts), and
 * ASSISTANT_FIRESTORE_REPORT names a JSON report of the files that ran.
 */
const args = process.argv.slice(2);
const shardArg = args.find((arg) => arg.startsWith('--shard='));
const shard = shardArg ? parseShard(shardArg) : undefined;
const extraEntries = args.filter((arg) => arg !== shardArg);
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error(
    'Start the Firestore emulator and set FIRESTORE_EMULATOR_HOST=127.0.0.1:8789. This command never uses a cloud database.',
  );
}
const response = await fetch(`http://${host}`, { signal: AbortSignal.timeout(5000) });
if (!response.ok) throw new Error('The Firestore emulator is not ready');

function run(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, {
      cwd: process.cwd(),
      env,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    const forwardSignal = (signal: NodeJS.Signals) => {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    };
    process.on('SIGINT', forwardSignal);
    process.on('SIGTERM', forwardSignal);
    child.once('error', reject);
    child.once('close', (code) => {
      process.off('SIGINT', forwardSignal);
      process.off('SIGTERM', forwardSignal);
      resolve(code ?? 1);
    });
  });
}

const target = allocateTestTarget(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL);
const testEnv: NodeJS.ProcessEnv = {
  ...isolatedTestEnvironment(process.env),
  DATABASE_URL: target.databaseUrl,
  TEST_DATABASE_URL: target.databaseUrl,
  ASSISTANT_TEST_TARGET_TOKEN: target.token,
  GCLOUD_PROJECT: 'demo-assistant-test',
  NODE_OPTIONS: [
    process.env.NODE_OPTIONS,
    `--import=${new URL('./deny-test-egress.mjs', import.meta.url).href}`,
  ]
    .filter(Boolean)
    .join(' '),
};

const files = [
  'packages/firestore',
  'packages/persistence',
  'packages/core/src/workflow/goal-occurrence-guard.test.ts',
  'packages/application/src/owner-editor.integration.test.ts',
  'packages/application/src/mobile-owner-memory-correction.driver.integration.test.ts',
  'apps/agent/src/firestore-dispatch.test.ts',
  'apps/agent/src/pulse-mail-actions.integration.test.ts',
  'apps/agent/src/firestore-mcp.test.ts',
  'apps/agent/src/firestore-owner-notices.test.ts',
  'apps/agent/src/firestore-boot.test.ts',
  'apps/agent/src/firestore-portable-web-workspace.test.ts',
  'apps/agent/src/a6-chat-replay.e2e.test.ts',
  'apps/agent/src/firestore-chat-stop.e2e.test.ts',
  'apps/agent/src/firestore-chat-operation-isolation.e2e.test.ts',
  'apps/agent/src/f5-health-source-gap.e2e.test.ts',
  'apps/agent/src/occasion-chat-correction.e2e.test.ts',
  'apps/agent/src/contact-alias-chat.e2e.test.ts',
  'apps/agent/src/relative-date-search.e2e.test.ts',
  'apps/agent/src/memory-forget-chat.e2e.test.ts',
  'apps/agent/src/firestore-google-calendar.test.ts',
  'apps/agent/src/household-handoff-foundation.integration.test.ts',
  'apps/agent/src/firestore-schedule.test.ts',
  'apps/agent/src/weekly-review-scheduler.test.ts',
  'apps/agent/src/weekly-on-call.test.ts',
  'apps/agent/src/vehicle-service-review.test.ts',
  'apps/agent/src/h1-household-replay.test.ts',
  'apps/agent/src/s03-replay.test.ts',
  'apps/agent/src/weekly-reconnect.test.ts',
  'apps/web/app/people/weekly-reconnect.integration.test.tsx',
  'apps/web/app/people/reconnect-encounter.integration.test.tsx',
  'apps/web/app/people/reconnect-text-receipt.integration.test.tsx',
  'packages/tools/src/relationship-text-receipt.integration.test.ts',
  'apps/agent/src/care-coverage.test.ts',
  'apps/agent/src/invitation-reminder.test.ts',
  'apps/agent/src/rsvp-replay.test.ts',
  'apps/agent/src/firestore-repair-schedule.test.ts',
  'apps/agent/src/firestore-awareness-schedule.test.ts',
  'apps/agent/src/firestore-approval.test.ts',
  'apps/agent/src/github-app-tool-composition.test.ts',
  'apps/agent/src/dictated-email.e2e.test.ts',
  'apps/agent/src/firestore-model-routing.test.ts',
  'apps/agent/src/firestore-runtime-smoke.test.ts',
  'apps/agent/src/firestore-executor.test.ts',
  'apps/agent/src/firestore-document-extraction.test.ts',
  'apps/agent/src/firestore-chat.test.ts',
  'apps/agent/src/firestore-application.test.ts',
  'apps/agent/src/firestore-graph-sync.test.ts',
  'apps/agent/src/firestore-memory-consolidation.test.ts',
  'apps/agent/src/firestore-memory-extraction.test.ts',
  'apps/agent/src/c4-people-identity.e2e.test.ts',
  'apps/agent/src/c4-birthday-age.integration.test.ts',
  'apps/web/lib/family-occasions.integration.test.ts',
  'apps/web/lib/mobile-today.integration.test.ts',
  'apps/web/lib/google-household-calendar.integration.test.ts',
  'apps/web/lib/mobile-person-occasions.integration.test.ts',
  'apps/web/lib/household-calendar-consent.integration.test.ts',
  'apps/web/lib/household-mail-consent.integration.test.ts',
  'apps/web/lib/school-rhythm.integration.test.ts',
  'apps/web/lib/mobile-person-open-items.integration.test.ts',
  'apps/agent/src/c5-family-calendar-scope.integration.test.ts',
  'apps/agent/src/firestore-watches.test.ts',
  'apps/agent/src/firestore-reminders.test.ts',
  'apps/agent/src/firestore-cloudtasks.test.ts',
  'apps/agent/src/firestore-boot-cloudtasks.test.ts',
  'apps/agent/src/firestore-full-composition.test.ts',
  'apps/agent/src/firestore-sweep.test.ts',
  'apps/agent/src/sweep-heartbeat.test.ts',
  'apps/agent/src/briefing-watchdog.test.ts',
  'apps/agent/src/birthday-gift-idea.test.ts',
  'apps/agent/src/gift-thank-you.test.ts',
  'apps/agent/src/proactive-canaries.test.ts',
  'apps/agent/src/sweep-recovery.test.ts',
  'apps/agent/src/firestore-maintenance-parity.test.ts',
  'apps/agent/src/firestore-job-callbacks.test.ts',
  'apps/agent/src/activity-diagnostics.e2e.test.ts',
  'apps/agent/src/firestore-health-monitor.test.ts',
  'apps/agent/src/firestore-reminder-delivery.test.ts',
  'apps/agent/src/daily-alert-limit.integration.test.ts',
  'apps/agent/src/pulse-kind-preferences.integration.test.ts',
  'apps/agent/src/firestore-ambient-refresh.test.ts',
  'apps/agent/src/home-weather.integration.test.ts',
  'apps/agent/src/b5-daily-weather.integration.test.ts',
  'apps/agent/src/saved-places.integration.test.ts',
  'apps/agent/src/firestore-open-loop-sweep.test.ts',
  'apps/agent/src/firestore-email-extraction.test.ts',
  'apps/agent/src/firestore-anomaly-scan.test.ts',
  'apps/agent/src/firestore-briefing.test.ts',
  'apps/agent/src/briefing-outdoor-weather.test.ts',
  'apps/agent/src/evening-look-ahead.test.ts',
  'apps/agent/src/renewal-scheduler.test.ts',
  'apps/agent/src/g1-booking-disclosure.test.ts',
  'apps/agent/src/calendar-change-digest.test.ts',
  'apps/agent/src/birthday-reminders.test.ts',
  'apps/agent/src/firestore-skill-reflection.test.ts',
  'apps/agent/src/firestore-self-maintenance.test.ts',
  'apps/agent/src/firestore-dream.test.ts',
  'apps/agent/src/firestore-self-improvement.test.ts',
  'apps/agent/src/firestore-graph-jobs.test.ts',
  'apps/agent/src/firestore-pulse.test.ts',
  'apps/agent/src/leave-trip.test.ts',
  'apps/agent/src/proactive-replay.test.ts',
  'apps/agent/src/s21-replay.test.ts',
  'apps/agent/src/s20-replay.test.ts',
  'apps/agent/src/s03-replay.test.ts',
  'apps/agent/src/h1-ambient-replay.test.ts',
  'apps/agent/src/h1-family-replay.test.ts',
  'apps/agent/src/h1-household-replay.test.ts',
  'apps/agent/src/birthday-replay.test.ts',
  'apps/agent/src/h1-care-replay.test.ts',
  'apps/agent/src/weekly-on-call.test.ts',
  'apps/agent/src/h1-renewal-replay.test.ts',
  'apps/agent/src/rsvp-replay.test.ts',
  'apps/agent/src/school-art-replay.test.ts',
  'apps/agent/src/s26-replay.test.ts',
  'apps/agent/src/invitation-admission.test.ts',
  'apps/agent/src/thanksgiving-pack-replay.test.ts',
  'apps/agent/src/school-form-admission.test.ts',
  'apps/agent/src/school-morning.test.ts',
  'apps/agent/src/gift-arrival-mail.test.ts',
  'apps/agent/src/appointment-commitment.test.ts',
  'apps/agent/src/c3-scheduled-intake.test.ts',
  'apps/agent/src/grounded-dream-briefing.test.ts',
  'apps/agent/src/trip-pack-replay.test.ts',
  'scripts/proactive-replay/s28-replay.test.ts',
  'packages/core/src/proactive/pulse-bill-due.test.ts',
  'apps/agent/src/proactive-replay-score.test.ts',
  'apps/agent/src/firestore-chat-segmentation.test.ts',
  'apps/agent/src/firestore-lookup-tools.test.ts',
  'apps/agent/src/firestore-push-notifier.test.ts',
  'apps/agent/src/overnight-notifications.test.ts',
  'apps/agent/src/firestore-sms-channel.test.ts',
  'apps/agent/src/firestore-application-confirmations.test.ts',
  'apps/agent/src/firestore-email-sync.test.ts',
  'apps/agent/src/bill-signal-portability.integration.test.ts',
  'apps/agent/src/anniversary-signal.integration.test.ts',
  'apps/agent/src/email-forwarded-extraction.e2e.test.ts',
  'scripts/mail-pipeline-census.test.ts',
  'scripts/firestore-qa-cleanup-preview.emulator.test.ts',
  'apps/agent/src/firestore-email-channel.test.ts',
  'apps/agent/src/firestore-document-search.test.ts',
  'apps/agent/src/firestore-document-processing.test.ts',
  'apps/agent/src/firestore-imports.test.ts',
  'apps/web/app/import/actions.firestore.test.ts',
  'apps/web/app/import/page.test.tsx',
  'apps/web/app/profile/voice/page.test.tsx',
  'apps/agent/src/firestore-goals-missions.test.ts',
  'apps/agent/src/firestore-proactive-follow-through.test.ts',
  'apps/agent/src/firestore-builtin-tools.test.ts',
  'apps/agent/src/recurring-digest.e2e.test.ts',
  'apps/agent/src/topic-watch.e2e.test.ts',
  'apps/agent/src/owner-work-chat.e2e.test.ts',
  'apps/web/app/costs/page.test.tsx',
  'apps/web/app/api/mobile/v1/costs/route.test.ts',
  'apps/web/app/packs/actions.firestore.test.ts',
  'apps/web/app/skills/actions.firestore.test.ts',
  'apps/web/app/skills/page.test.tsx',
  'apps/web/app/settings/page.test.tsx',
  'apps/web/app/settings/news-settings.integration.test.tsx',
  'apps/web/app/settings/home-weather.firestore.test.tsx',
  'apps/web/app/settings/leave-trip.integration.test.tsx',
  'apps/web/lib/task-activity.firestore.test.ts',
  'apps/web/app/api/files/route.firestore.test.ts',
  'apps/web/app/profile/page.firestore.test.tsx',
  'apps/web/app/profile/memories/page.test.tsx',
  'apps/web/app/api/mobile/v1/people/route.test.ts',
  'apps/web/app/api/mobile/v1/activity/[id]/route.test.ts',
  'apps/web/lib/chat-server.test.ts',
  'apps/web/app/api/mobile/v1/location/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/[id]/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/[id]/contact-birthday/route.integration.test.ts',
  'apps/web/app/api/mobile/v1/memory/profile/maintenance.firestore.test.ts',
  'apps/web/app/anomalies/actions.firestore.test.ts',
  'apps/web/app/api/mobile/v1/memory/commitments/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/[id]/occasions/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/settings/reminders/[id]/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/settings/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/suggestions/[id]/route.firestore.test.ts',
  'apps/web/app/approvals/actions.firestore.test.ts',
  'apps/web/app/settings/settings-controls.firestore.test.ts',
  'apps/web/app/suggestions/actions.firestore.test.ts',
  'packages/modules/src/watches/web-watch-cycles.firestore.test.ts',
  'packages/tools/src/builtin/goal-progress.firestore.test.ts',
  'packages/tools/src/reminders.firestore.test.ts',
  'apps/web/lib/mobile-improvements-server.test.ts',
  'apps/web/lib/mobile-payroll.integration.test.ts',
  'apps/web/app/tasks/actions.firestore.test.ts',
  'apps/web/app/chat/actions.firestore.test.ts',
  'apps/web/app/api/mobile/v1/devices/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/chat/forms/route.firestore.test.ts',
  'apps/web/app/profile/actions.firestore.test.ts',
  'apps/web/app/profile/about/page.test.tsx',
  'apps/web/app/api/mobile/v1/memory/library/route.test.ts',
  'apps/web/app/api/mobile/v1/memory/profile/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/documents/route.firestore.test.ts',
  'apps/web/app/api/mobile/v1/mcp/route.test.ts',
  'apps/web/app/api/mobile/v1/knowledge/route.firestore.test.ts',
  'apps/web/app/profile/knowledge/knowledge.firestore.test.ts',
  'apps/web/app/people/page.test.tsx',
  'apps/web/app/people/[id]/page.test.tsx',
  'apps/web/lib/owner-memory-removal.emulator.test.ts',
  'apps/web/lib/firestore-mobile-workspace.test.ts',
  'apps/web/lib/mobile-noticing-health.emulator.test.ts',
  'apps/web/lib/owner-editor-removal.emulator.test.ts',
  'apps/web/lib/owner-editor-create.emulator.test.ts',
  'scripts/firestore-watch-smoke.test.ts',
  'scripts/h3-plan-review-dismissals.integration.test.ts',
  'scripts/consumer-owner-claim.test.ts',
  'scripts/profile-library-parity.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/[id]/contact-field.integration.test.ts',
  'apps/web/app/api/mobile/v1/memory/people/[id]/contact-people.integration.test.ts',
  'scripts/profile-people-read.test.ts',
  'scripts/mobile-workspace-memory.test.ts',
  'apps/agent/src/task-runner.test.ts',
  'packages/tools/src/dispatcher.firestore.test.ts',
  ...extraEntries,
];

let status = 1;
try {
  status = await run(['--filter', '@assistant/db', 'test:prepare'], testEnv);
  if (status === 0) {
    const report = process.env.ASSISTANT_FIRESTORE_REPORT;
    status = await run(
      [
        'exec',
        'vitest',
        'run',
        '--testTimeout=30000',
        ...(report ? ['--reporter=default', '--reporter=json', `--outputFile.json=${report}`] : []),
        ...(shard ? shardFiles(files, shard, testEnv) : files),
      ],
      testEnv,
    );
  }
} finally {
  try {
    const cleanup = await run(['--filter', '@assistant/db', 'test:cleanup'], {
      ...testEnv,
      ASSISTANT_TEST_CLEANUP: '1',
    });
    if (cleanup !== 0 && status === 0) status = cleanup;
  } catch (error) {
    console.error(
      `Test database cleanup failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    if (status === 0) status = 1;
  }
}
process.exitCode = status;
