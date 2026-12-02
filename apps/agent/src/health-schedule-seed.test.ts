import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { schedules } from '@assistant/db';
import { ASSISTANT_HEALTH_MONITOR_SCHEDULE } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const run = promisify(execFile);

it('upgrades active managed PostgreSQL health timers and preserves edited and paused timers', async () => {
  const { db, databaseUrl, close } = await createIsolatedTestDatabase();
  try {
    const { name, taskTemplate } = ASSISTANT_HEALTH_MONITOR_SCHEDULE;
    const [timer] = await db.select().from(schedules).where(eq(schedules.name, name));
    if (!timer) throw new Error('Synthetic health monitor timer missing');
    const row = eq(schedules.id, timer.id);
    const nextRunAt = new Date('2026-11-20T08:15:00Z');
    const updatedAt = new Date('2026-11-18T08:00:00Z');
    for (const scenario of [
      { name: 'daily', revision: 1, priorCron: '15 1 * * *', enabled: true, upgrade: true },
      { name: 'hourly', revision: 2, priorCron: '15 * * * *', enabled: true, upgrade: true },
      { name: 'edited', revision: 2, priorCron: '15 * * * *', enabled: true, upgrade: false },
      {
        name: 'paused daily',
        revision: 1,
        priorCron: '15 1 * * *',
        enabled: false,
        upgrade: false,
      },
      {
        name: 'paused hourly',
        revision: 2,
        priorCron: '15 * * * *',
        enabled: false,
        upgrade: false,
      },
    ]) {
      const cron = scenario.name === 'edited' ? '10 */2 * * *' : scenario.priorCron;
      const startingTemplate =
        scenario.name === 'edited'
          ? { ...taskTemplate, instruction: 'Synthetic owner edit' }
          : taskTemplate;
      await db
        .update(schedules)
        .set({
          cron,
          enabled: scenario.enabled,
          taskTemplate: startingTemplate,
          seedTemplateRevision: scenario.revision,
          seedDefinition: { cron: scenario.priorCron, taskTemplate },
          seedReviewRequired: false,
          nextRunAt,
          updatedAt,
        })
        .where(row);

      await run('pnpm', ['--filter', '@assistant/db', 'seed'], {
        env: { ...process.env, DATABASE_URL: databaseUrl, TEST_DATABASE_URL: databaseUrl },
      });

      const [actual] = await db.select().from(schedules).where(row);
      expect(actual, scenario.name).toMatchObject({
        id: timer.id,
        enabled: scenario.enabled,
        cron: scenario.upgrade ? '15,45 * * * *' : cron,
        taskTemplate: startingTemplate,
        seedTemplateRevision: scenario.upgrade ? 3 : scenario.revision,
        seedDefinition: {
          cron: scenario.upgrade ? '15,45 * * * *' : scenario.priorCron,
          taskTemplate,
        },
        seedReviewRequired: scenario.name === 'edited',
        nextRunAt: scenario.upgrade ? null : nextRunAt,
      });
      if (!scenario.enabled) expect(actual?.updatedAt).toEqual(updatedAt);
    }
  } finally {
    await close();
  }
}, 90_000);
