import { expect, vi } from 'vitest';
import { feedUrl, type NewsSourceFixtureInput, profile } from './s28-replay.fixture.js';

export async function newsSource(input: NewsSourceFixtureInput) {
  const [{ POST }, { changeNewsSettings }, postgres, firestore] = await Promise.all([
    import('../../apps/web/app/api/internal/briefing-news/route.js'),
    import('../../apps/web/app/settings/news-actions.js'),
    import('@assistant/db'),
    import('@assistant/firestore'),
  ]);
  const repository = input.db
    ? postgres.createPostgresNewsProfileRepository(input.db)
    : input.store && firestore.createFirestoreNewsProfileRepository(input.store);
  if (!repository) throw new Error('Missing disposable profile repository');
  const read = () => repository.read(input.ownerId);

  async function change(command: string, fields: Record<string, string> = {}) {
    input.authenticate();
    const previous = await read();
    const form = new FormData();
    form.set('command', command);
    if (previous) form.set('revision', previous.revision);
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const receipt = await changeNewsSettings(null, form);
    return { receipt, saved: await read() };
  }

  const serviceReceipts: unknown[] = [];
  let withdraw = false;
  const disable = async () => {
    const result = await change('disable');
    expect(result).toMatchObject({
      receipt: { message: 'This whole feed is muted.' },
      saved: { enabled: false, sourceAuthority: null },
    });
    return result;
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (target, init) => {
    expect(String(target)).toBe('http://localhost:3000/api/internal/briefing-news');
    const request = new Request(target, init);
    expect(request.redirect).toBe('error');
    expect(request.headers.get('cookie')).toBeNull();
    const claim = await request.clone().json();
    const response = await POST(request);
    const result = response.status === 200 ? await response.clone().json() : null;
    serviceReceipts.push({ claim, status: response.status, result });
    if (withdraw) {
      withdraw = false;
      // Revoke through Settings after the real route verifies and reads the source,
      // while the guarded worker publication still has to accept the response.
      expect(response.status).toBe(200);
      serviceReceipts.push({ withdrawal: await disable() });
    }
    return response;
  });

  return {
    async grant() {
      const current = await read();
      if (!current) {
        const saved = await change('save', {
          topics: profile.topics.join('\n'),
          places: profile.places.join('\n'),
          feedUrl,
        });
        expect(saved).toMatchObject({
          receipt: { message: 'News settings saved.' },
          saved: { ...profile, sourceAuthority: null },
        });
      }
      const granted = await change('enable');
      expect(granted).toMatchObject({
        receipt: { message: 'News settings saved.' },
        saved: { ...profile, sourceAuthority: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      return granted;
    },
    disable,
    withdrawAfterRead() {
      withdraw = true;
    },
    receipts: () => serviceReceipts,
  };
}
