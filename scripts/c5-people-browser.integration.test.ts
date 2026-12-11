import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { occasions } from '@assistant/db';
import { createInstallationStore } from '@assistant/firestore';
import { inArray } from 'drizzle-orm';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { createPostgresFamilyOccasionFixture } from '../packages/tools/test-fixtures/c5-family-occasion.js';
import {
  basic5IsolatedWebEnvironment,
  createBasic5AuthCookie,
} from './basic5-browser-acceptance-support.js';

const emulator = process.env.FIRESTORE_EMULATOR_HOST ?? '';
for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(
    process.env.C5_LOCAL_BROWSER !== '1' ||
      (driver === 'firestore' && !/^(localhost|127\.0\.0\.1):\d+$/u.test(emulator)),
  )(
    `confirms and reopens two same-name relatives and the anniversary through People on ${driver}`,
    async () => {
      const pg = driver === 'postgres' ? await createPostgresFamilyOccasionFixture() : null;
      const projectId = 'demo-assistant-test';
      const installationId = `c5-browser-${randomUUID()}`;
      const store = pg ? null : createInstallationStore({ projectId, installationId });
      const agentId = pg?.agentId ?? randomUUID();
      const [ownerId, nieceId, cousinId] = [randomUUID(), randomUUID(), randomUUID()];
      const ids = [ownerId, nieceId, cousinId];
      const fixtureHome = await mkdtemp(path.join(tmpdir(), 'c5-browser-'));
      const evidenceDir = path.join(fixtureHome, 'evidence');
      await mkdir(evidenceDir);
      const port = await new Promise<number>((resolve, reject) => {
        const reservation = createServer().once('error', reject);
        reservation.listen(0, '127.0.0.1', () => {
          const address = reservation.address();
          reservation.close(() => {
            if (address && typeof address !== 'string') resolve(address.port);
            else reject(new Error('No loopback port'));
          });
        });
      });
      const repo = fileURLToPath(new URL('../', import.meta.url));
      const origin = `http://127.0.0.1:${port}`;
      const ownerEmail = 'c5-browser-owner@example.invalid';
      const authSecret = randomBytes(32).toString('base64url');
      const serverLog = path.join(evidenceDir, 'web.log');
      const serverOutput = await open(serverLog, 'w');
      const web = spawn(
        path.join(repo, 'apps/web/node_modules/.bin/next'),
        ['start', '--hostname', '127.0.0.1', '--port', String(port)],
        {
          cwd: path.join(repo, 'apps/web'),
          stdio: ['ignore', serverOutput.fd, serverOutput.fd],
          env: {
            ...basic5IsolatedWebEnvironment({
              source: process.env,
              databaseUrl: process.env.DATABASE_URL ?? '',
              targetToken: process.env.ASSISTANT_TEST_TARGET_TOKEN ?? '',
              ownerEmail,
              ownerName: 'Example Owner',
              authSecret,
              emptyHome: fixtureHome,
              authUrl: origin,
              embeddingBaseUrl: origin,
              denyEgressPreloader: path.join(repo, 'scripts/deny-test-egress.mjs'),
            }),
            QUEUE_DRIVER: 'local',
            ...(store
              ? {
                  PERSISTENCE_DRIVER: 'firestore',
                  GCP_PROJECT: projectId,
                  ASSISTANT_WORKSPACE_ID: installationId,
                  FIRESTORE_AGENT_ID: agentId,
                  FIRESTORE_DATABASE_ID: '(default)',
                  FIRESTORE_EMULATOR_HOST: emulator,
                  FIRESTORE_EMBEDDING_SPACE: JSON.stringify({
                    provider: 'offline-test',
                    model: 'c5-browser',
                    dimensions: 1536,
                    revision: '1',
                  }),
                }
              : {}),
          },
        },
      );
      await serverOutput.close();
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        const people = [
          { id: ownerId, name: 'Example Owner', trust: 'owner', relationship: '', emails: [] },
          {
            id: nieceId,
            name: 'Ellis Vale',
            trust: 'known',
            relationship: 'niece',
            emails: ['niece@example.invalid'],
          },
          { id: cousinId, name: 'Ellis Vale', trust: 'known', relationship: 'cousin', emails: [] },
        ];
        const previous = {
          id: randomUUID(),
          agentId,
          contactId: ownerId,
          kind: 'anniversary',
          month: 2,
          day: 14,
          year: null,
          ownerConfirmed: false,
          quarantined: false,
          recurrence: 'annual',
          label: '',
          notes: '',
          leadDays: 7,
          originTrust: 'owner',
          source: 'profile',
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        const named = {
          ...previous,
          id: randomUUID(),
          day: 27,
          label: 'Studio opening',
          ownerConfirmed: true,
        };
        await pg?.seed(people, [previous, named]);
        if (store) {
          await store
            .doc('agents', agentId)
            .set({ id: agentId, name: 'Example Owner', timezone: 'UTC' });
          await Promise.all(
            people.map((person) =>
              store.doc('contacts', person.id).set({
                ...person,
                agentId,
                phones: [],
                aliases: [],
                notes: '',
                createdAt: new Date(),
                updatedAt: new Date(),
              }),
            ),
          );
          await Promise.all(
            [previous, named].map((row) => store.doc('occasions', row.id).set(row)),
          );
        }
        for (let attempt = 0; attempt < 50; attempt++) {
          if (web.exitCode !== null) throw new Error('Local web server exited');
          if (
            await fetch(`${origin}/api/health`).then(
              (r) => r.ok,
              () => false,
            )
          )
            break;
          if (attempt === 49) throw new Error('Local web server did not start');
          await delay(300);
        }
        browser = await chromium.launch({
          executablePath: process.env.C5_CHROMIUM,
          headless: true,
        });
        const context = await browser.newContext({
          viewport: { width: 1100, height: 950 },
          reducedMotion: 'reduce',
        });
        await context.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
        await context.addCookies([
          {
            ...(await createBasic5AuthCookie({
              email: ownerEmail,
              subject: 'c5-synthetic-owner',
              formSessionScope: randomUUID(),
              secret: authSecret,
            })),
            url: origin,
          },
        ]);
        const page = await context.newPage();
        const entry = await page.goto(`${origin}/profile`);
        expect(entry?.status(), `Open Memory on ${driver}. Server log: ${serverLog}`).toBe(200);
        expect(page.url(), `Owner session should open Memory. Server log: ${serverLog}`).toBe(
          `${origin}/profile`,
        );
        const openReview = async (includeContacts = false) => {
          await page
            .getByRole('navigation', { name: 'Memory', exact: true })
            .getByRole('link', { name: 'People', exact: true })
            .click();
          await page.waitForURL(`${origin}/people`);
          await page.getByText('Review family occasions', { exact: true }).click();
          expect(
            await page
              .getByRole('checkbox', { name: 'Include dates from my selected Household calendars' })
              .isChecked(),
          ).toBe(false);
          if (includeContacts) {
            await page.getByLabel(/Contacts export/).setInputFiles({
              name: 'synthetic.vcf',
              mimeType: 'text/vcard',
              buffer: Buffer.from(
                [
                  'BEGIN:VCARD',
                  'VERSION:3.0',
                  'FN:Ellis Vale',
                  'EMAIL:niece@example.invalid',
                  'BDAY:2010-04-09',
                  'END:VCARD',
                ].join('\r\n'),
              ),
            });
          }
          await page.getByRole('button', { name: 'Find dates to review' }).click();
          await page.getByText('Your anniversary', { exact: false }).first().waitFor();
        };
        await openReview(true);
        const decisions = [
          {
            id: nieceId,
            title: /Ellis Vale’s birthday.*niece/u,
            month: '4',
            day: '9',
            date: 'April 9',
            type: 'birthday',
          },
          {
            id: cousinId,
            title: /Ellis Vale’s birthday.*cousin/u,
            month: '8',
            day: '21',
            date: 'August 21',
            type: 'birthday',
          },
          {
            id: ownerId,
            title: /Your anniversary/u,
            month: '2',
            day: '17',
            date: 'February 17',
            type: 'anniversary',
          },
        ];
        const receipts = [];
        for (const decision of decisions) {
          const row = page
            .locator('details')
            .filter({ has: page.locator('summary').filter({ hasText: decision.title }) })
            .filter({ has: page.getByRole('form') })
            .last();
          if (decision.id === nieceId) {
            await row.getByText('Contacts', { exact: true }).waitFor();
            await row.getByRole('button', { name: 'Use April 9' }).click();
          } else {
            await row.getByRole('spinbutton', { name: 'Month' }).fill(decision.month);
            await row.getByRole('spinbutton', { name: 'Day' }).fill(decision.day);
          }
          if (decision.id === ownerId)
            await row.getByText('This replaces the family anniversary on February 14.').waitFor();
          const response = page.waitForResponse(
            (reply) =>
              new URL(reply.url()).pathname === '/api/people/family-occasions' &&
              reply.request().postDataJSON()?.action === 'confirm',
          );
          await row.getByRole('button', { name: `Confirm ${decision.type}` }).click();
          const reply = await response;
          expect(reply.status()).toBe(200);
          receipts.push({ ...(await reply.json()), contactId: decision.id });
          await row.getByText(`Confirmed ${decision.date}.`, { exact: true }).waitFor();
        }
        await page.getByRole('link', { name: 'Memory', exact: true }).first().click();
        await page.waitForURL(`${origin}/profile`);
        await openReview();
        for (const decision of decisions) {
          const summary = page.locator('summary').filter({ hasText: decision.title });
          await summary.getByText(/Confirmed/u).waitFor();
          await summary.click();
          await page
            .getByText(`Saved dates ${decision.date} (confirmed)`, { exact: true })
            .waitFor();
        }
        const shippingRow = () =>
          page
            .locator('summary')
            .filter({ hasText: /Ellis Vale’s birthday.*niece/u })
            .locator('..');
        const shippingInput = () =>
          shippingRow().getByRole('spinbutton', {
            name: 'Gift shipping lead (calendar days, optional)',
          });
        await shippingInput().fill('14');
        const shippingResponse = page.waitForResponse(
          (reply) =>
            new URL(reply.url()).pathname === '/api/people/family-occasions' &&
            reply.request().postDataJSON()?.action === 'shipping-lead',
        );
        await shippingRow().getByRole('button', { name: 'Save shipping lead' }).click();
        const shippingReply = await shippingResponse;
        expect(shippingReply.status()).toBe(200);
        const shippingReceipt = await shippingReply.json();
        expect(shippingReceipt).toMatchObject({ id: receipts[0]?.id, shippingLeadDays: 14 });
        await shippingRow().getByRole('status').getByText('Shipping lead saved.').waitFor();
        await page.getByRole('link', { name: 'Memory', exact: true }).first().click();
        await page.waitForURL(`${origin}/profile`);
        await openReview();
        await shippingRow().locator('summary').click();
        expect(await shippingInput().inputValue()).toBe('14');
        const canonical = pg
          ? await pg.db.select().from(occasions).where(inArray(occasions.contactId, ids))
          : (await store?.collection('occasions').get())?.docs.map((doc) => doc.data());
        expect(canonical).toHaveLength(4);
        expect(canonical).toContainEqual(
          expect.objectContaining({ id: named.id, label: named.label }),
        );
        expect(canonical).not.toContainEqual(expect.objectContaining({ id: previous.id }));
        for (const receipt of receipts) {
          expect(canonical).toContainEqual(
            expect.objectContaining({
              id: receipt.id,
              contactId: receipt.contactId,
              month: receipt.month,
              day: receipt.day,
              ownerConfirmed: true,
              quarantined: false,
              recurrence: 'annual',
            }),
          );
        }
        expect(canonical).toContainEqual(
          expect.objectContaining({ id: shippingReceipt.id, shippingLeadDays: 14, leadDays: 7 }),
        );
        console.log(
          'D6_BROWSER_READBACK',
          JSON.stringify({ driver, id: shippingReceipt.id, leadDays: 14 }),
        );
        const screenshot = path.join(evidenceDir, 'people-reopened.png');
        await page.screenshot({ path: screenshot, fullPage: true, animations: 'disabled' });
        console.log(
          `C5_BROWSER ${JSON.stringify({ driver, namedAnniversaryPreserved: named.id, journey: 'Memory → People → review → confirm → Memory → People → reopen', receipts, screenshot })}`,
        );
      } finally {
        await browser?.close();
        web.kill('SIGTERM');
        await pg?.dispose(ids);
        if (store) {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        }
      }
    },
    90_000,
  );
}
