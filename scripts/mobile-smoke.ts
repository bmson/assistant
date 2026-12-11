import { agents, createDb, tasks } from '@assistant/db';
import { and, eq } from 'drizzle-orm';
import { chromium, type Page } from 'playwright';
import { mobileSmokeRequest, withMobileSmokeServer } from './mobile-smoke-server.js';
import { type AllocatedTestTarget, assertAllocatedTestDatabaseOwnership } from './test-target.js';
import { restrictQaBrowserContext } from './visual-qa/qa-installation.js';

async function checkActivityArchive(page: Page, baseUrl: string, target: AllocatedTestTarget) {
  const db = createDb(target.databaseUrl, { max: 1 });
  try {
    await assertAllocatedTestDatabaseOwnership(db, target);
    const [owner] = await db.select({ id: agents.id }).from(agents).limit(1);
    if (!owner) throw new Error('The disposable Activity fixture has no owner.');
    const title = 'Completed smoke checklist';
    const [task] = await db
      .insert(tasks)
      .values({ agentId: owner.id, title, type: 'adhoc', status: 'done', trust: 'owner' })
      .returning({ id: tasks.id });
    if (!task) throw new Error('The disposable Activity task could not be created.');
    const readArchiveTime = async () => {
      const [row] = await db
        .select({ archivedAt: tasks.archivedAt })
        .from(tasks)
        .where(and(eq(tasks.id, task.id), eq(tasks.agentId, owner.id)));
      if (!row) throw new Error('The Activity fixture record is missing.');
      return row.archivedAt;
    };

    await page.goto(`${baseUrl}/tasks`);
    const taskLink = page.locator(`a[href="/tasks/${task.id}"]`, { hasText: title });
    const row = page.getByRole('article').filter({ has: taskLink });
    await row.getByRole('button', { name: 'Archive', exact: true }).click();
    await row.waitFor({ state: 'detached' });
    await page.getByRole('link', { name: /^Archived \(/ }).click();
    await row.getByRole('button', { name: 'Restore', exact: true }).waitFor();
    const archivedAt = await readArchiveTime();
    if (!archivedAt) throw new Error('Archive did not persist on the task.');

    await row.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.waitForURL(`${baseUrl}/tasks/${task.id}`);
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    await page.getByRole('main').getByRole('link', { name: 'Activity', exact: true }).click();
    await row.getByRole('button', { name: 'Archive', exact: true }).waitFor();
    if ((await readArchiveTime()) !== null) throw new Error('Restore did not persist on the task.');
    console.log(
      `Activity task ${task.id} was archived at ${archivedAt.toISOString()} and restored.`,
    );
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

await withMobileSmokeServer(async (baseUrl, serverRunning, target) => {
  const browserPath = process.env.SMOKE_BROWSER_PATH;
  const browser = await chromium.launch({
    headless: true,
    ...(browserPath
      ? { executablePath: browserPath }
      : { channel: process.env.SMOKE_BROWSER_CHANNEL ?? 'chrome' }),
  });
  const failures: string[] = [];
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const request = mobileSmokeRequest(context.request, baseUrl, serverRunning);
    const root = await request('/');
    const rootDestination = root.headers().location;
    if (
      root.status() !== 307 ||
      !rootDestination ||
      new URL(rootDestination, baseUrl).href !== `${baseUrl}/settings`
    )
      throw new Error('The private smoke root did not redirect to Settings.');
    const activityForms = new Set<string>();
    await restrictQaBrowserContext(context, baseUrl, serverRunning, activityForms);
    const page = await context.newPage();
    page.on('pageerror', (error) => failures.push(error.message));
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 900 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
      await page.waitForURL(`${baseUrl}/settings`);
      await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Mobile app connection', exact: true }).waitFor();
      for (const name of ['Chat', 'Activity', 'Memory', 'Settings', 'Audit trail']) {
        const link = page
          .getByRole('navigation', { name: 'Main navigation' })
          .getByRole('link', { name, exact: true });
        const bounds = await link.boundingBox();
        if (!bounds || bounds.height < 44) throw new Error(`${name} needs a 44px touch target`);
      }
      const viewportMeta = await page.locator('meta[name="viewport"]').getAttribute('content');
      if (viewportMeta?.includes('user-scalable=no'))
        throw new Error('Browser zoom must remain available');
      await page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('link', { name: 'Activity', exact: true })
        .click();
      await page.waitForURL(`${baseUrl}/tasks`);
      await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
      await page
        .getByRole('navigation', { name: 'Filter activity' })
        .getByRole('link', { name: 'Needs you', exact: true })
        .waitFor();
      await page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('link', { name: 'Audit trail' })
        .click();
      await page.getByRole('heading', { name: 'Audit trail', exact: true }).waitFor();
      await page.getByLabel('Search recorded work').fill('smoke-no-matching-record');
      await page.getByRole('button', { name: 'Filter', exact: true }).click();
      await page.waitForURL(
        (url) =>
          url.pathname === '/audit' && url.searchParams.get('q') === 'smoke-no-matching-record',
      );
      await page
        .getByText(
          'No matches in this scanned page. Continue to older records if available, or change the filters.',
          { exact: true },
        )
        .waitFor();
      const overflowing = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      if (overflowing) throw new Error(`Audit trail overflows at ${viewport.width}px`);

      await page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('link', { name: 'Chat', exact: true })
        .click();
      await page.waitForURL((url) => url.origin === baseUrl && url.pathname === '/chat');
      await page.getByRole('log', { name: 'Conversation' }).waitFor();
      await page.getByRole('combobox', { name: 'Message' }).waitFor();

      await page.goto(`${baseUrl}/chat/all`, { waitUntil: 'domcontentloaded' });
      await page.waitForURL((url) => url.origin === baseUrl && url.pathname === '/chat/all');
      await page.getByRole('heading', { name: 'All chats', exact: true }).waitFor();
      const chatOverflowing = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      if (chatOverflowing) throw new Error(`Chat history overflows at ${viewport.width}px`);
    }
    // These exact owner pages are intentionally browseable. Check real content,
    // not just a 200 that could be a Settings redirect or a load-error shell.
    for (const [path, heading] of [
      ['/profile', 'What I remember'],
      ['/people', 'People'],
      ['/profile/knowledge?view=library', 'Saved notes'],
      ['/profile/knowledge?view=map', 'Map'],
    ] as const) {
      const result = await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
      if (result?.status() !== 200 || new URL(page.url()).pathname !== path.split('?')[0])
        throw new Error(`Memory browse route ${path} did not return its own page`);
      await page.getByRole('heading', { name: heading, exact: true }).waitFor();
      if (path === '/profile') {
        await page.locator('main').getByRole('link', { name: 'People', exact: true }).waitFor();
        await page
          .getByRole('navigation', { name: 'Memory', exact: true })
          .getByRole('link', { name: 'Saved notes', exact: true })
          .waitFor();
      } else if (path === '/people') {
        await page.getByLabel('Search people', { exact: true }).waitFor();
        if ((await page.locator('form:has(input[name="q"])').getAttribute('method')) !== 'get')
          throw new Error('People search must remain a GET form');
      } else {
        const memoryNav = page.getByRole('navigation', { name: 'Memory', exact: true });
        await memoryNav.waitFor();
        if ((await memoryNav.count()) !== 1)
          throw new Error('Memory browse pages must expose one primary Memory navigation');
        const mapLink = page.getByRole('link', { name: 'Map', exact: true });
        await mapLink.waitFor();
        if ((await memoryNav.getByRole('link', { name: 'Map', exact: true }).count()) !== 0)
          throw new Error(
            'Map must remain a visible secondary link outside the primary Memory nav',
          );
        const filters = page.locator('form[action="/profile/knowledge"]');
        await filters
          .getByLabel(path.endsWith('view=map') ? 'Search items by name' : 'Search saved notes', {
            exact: true,
          })
          .waitFor();
        if ((await filters.getAttribute('method')) !== 'get')
          throw new Error('Memory browse filters must remain a GET form');
      }
    }
    const missingPerson = '00000000-0000-4000-8000-000000000099';
    for (const path of ['/profile', '/people', '/profile/knowledge', `/people/${missingPerson}`]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const result = await request(path, {
          method,
          headers: { 'next-action': 'smoke-must-not-dispatch' },
        });
        if (result.status() !== 405 || result.headers().location)
          throw new Error(`Browse mutation ${method} ${path} must be rejected before dispatch`);
      }
    }
    activityForms.add(`${baseUrl}/tasks`);
    activityForms.add(`${baseUrl}/tasks?view=archived`);
    await checkActivityArchive(page, baseUrl, target);
    activityForms.clear();
    const missingTask = '00000000-0000-4000-8000-000000000098';
    for (const path of ['/tasks', `/tasks/${missingTask}`]) {
      const result = await request(path, { method: 'PATCH' });
      if (result.status() !== 410 || result.headers().location)
        throw new Error(`Unsupported Activity method PATCH ${path} must stay unavailable`);
    }
    for (const path of [
      '/tasks/not-a-task-id',
      `/tasks/${missingTask}/extra`,
      '/documents',
      '/people/not-an-id',
      `/people/${missingPerson}/extra`,
      '/profile/about',
      '/profile/knowledge/extra',
    ]) {
      const result = await request(path);
      const location = result.headers().location;
      const destination = location ? new URL(location, baseUrl).href : '';
      if (result.status() !== 307 || destination !== `${baseUrl}/settings`)
        throw new Error(
          `Retired route ${path} returned ${result.status()} with location ${location ?? 'missing'}`,
        );
      const mutation = await request(path, { method: 'POST' });
      if (mutation.status() !== 410 || mutation.headers().location)
        throw new Error(`Retired mutation POST ${path} must stay unavailable`);
    }
    const health = await request('/api/health');
    if (!health.ok()) throw new Error('Backend health check failed');
    if (failures.length) throw new Error(failures.join('\n'));
    console.log(
      'Owner chat, Activity, chat history, Memory navigation, Settings, mobile access, audit filters, and browser zoom passed at three viewport sizes. Activity Archive and Restore, unsupported methods, Memory browse content and retired routes passed.',
    );
  } finally {
    await browser.close();
  }
});
