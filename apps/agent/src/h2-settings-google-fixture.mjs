// Imported only by the disposable browser test worker, after its egress guard.
if (
  process.env.H2_SETTINGS_GOOGLE_FIXTURE !== 'synthetic' ||
  process.env.BOT_GOOGLE_REFRESH_TOKEN !== 'test-token' ||
  process.env.ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS !== '1'
) {
  throw new Error('H2 browser provider fixture requires synthetic credentials');
}
// The egress guard clears provider secrets. Add back only this fake value.
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
  if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token')
    return Response.json({
      access_token: 'synthetic-h2-token',
      expires_in: 3600,
      token_type: 'Bearer',
    });
  if (
    url.origin === 'https://www.googleapis.com' &&
    url.pathname === '/calendar/v3/users/me/calendarList/pulse%40example.test'
  )
    return Response.json({
      id: 'pulse@example.test',
      primary: true,
      accessRole: 'owner',
      dataOwner: 'pulse@example.test',
    });
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
    throw new Error('Unexpected H2 browser provider request');
  return localFetch(input, init);
};
