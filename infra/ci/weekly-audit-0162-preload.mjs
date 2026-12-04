// Mounted only in the disposable package rehearsal, after the egress guard.
import { readFileSync } from 'node:fs';

if (
  process.env.ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS !== '1' ||
  process.env.BOT_GOOGLE_REFRESH_TOKEN !== 'h2-package-refresh'
) {
  throw new Error('Synthetic 0162 package credentials required');
}
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'h2-package-client-secret';
const NativeDate = Date;
const dateNow = () => {
  const value = readFileSync('/qualification/clock', 'utf8');
  if (!/^\d{13}$/.test(value)) throw new Error('Invalid synthetic clock');
  return Number(value);
};
if (process.env.H2_FAKE_CLOCK === '1')
  globalThis.Date = class extends NativeDate {
    constructor(...args) {
      super(...(args.length ? args : [dateNow()]));
    }
    static now() {
      return dateNow();
    }
  };

const fetchLocal = globalThis.fetch;
const account = 'pulse@example.test';
const owner = 'owner@example.test';
const cal = encodeURIComponent(account);
const row = {
  id: account,
  primary: true,
  accessRole: 'owner',
  dataOwner: account,
  timeZone: 'UTC',
};
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'www.googleapis.com' || url.hostname === 'oauth2.googleapis.com')
    console.log('synthetic calendar provider:', url.pathname, url.searchParams.get('timeMin'));
  if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token') {
    return Response.json({
      access_token: 'h2-synthetic-access',
      expires_in: 3600,
      token_type: 'Bearer',
    });
  }
  if (url.origin === 'https://www.googleapis.com') {
    if (url.pathname === `/calendar/v3/users/me/calendarList/${cal}`) return Response.json(row);
    if (url.pathname === '/calendar/v3/users/me/calendarList')
      return Response.json({ items: [row] });
    if (url.pathname === `/calendar/v3/calendars/${cal}/events`) {
      const start = process.env.H2_EVENT_START;
      if (!start || !Number.isFinite(Date.parse(start)))
        throw new Error('Invalid synthetic event start');
      const included =
        Date.parse(url.searchParams.get('timeMin')) <= Date.parse(start) &&
        Date.parse(start) < Date.parse(url.searchParams.get('timeMax'));
      return Response.json({
        items: included
          ? [
              {
                id: 'synthetic-physical-visit',
                summary: 'Synthetic venue visit',
                location: 'Synthetic Hall',
                start: { dateTime: start },
                end: { dateTime: new Date(Date.parse(start) + 3_600_000).toISOString() },
                status: 'confirmed',
                attendees: [{ email: owner, responseStatus: 'accepted' }],
              },
            ]
          : [],
      });
    }
  }
  return fetchLocal(input, init);
};
