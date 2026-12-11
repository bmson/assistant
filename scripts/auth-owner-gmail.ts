/**
 * One-time OAuth grant for the OWNER's own Gmail.
 *
 * Prereqs (see infra/gcp/oauth-setup.md):
 *   - GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET and OWNER_EMAIL in .env
 *   - The OAuth client must allow redirect URI http://localhost:8123/callback
 *   - The Gmail API enabled on the client's project
 *
 * Run: pnpm auth:owner-gmail — then sign in as the owner in the browser.
 * On success the refresh token is written to .env as OWNER_GMAIL_REFRESH_TOKEN.
 *
 * gmail.modify lets the assistant read, label and draft in the owner's mailbox
 * and send from it. Sending stays behind owner approval. Permanent deletion is
 * the one thing it does not grant.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { envFile as envPath, loadConfig } from '@assistant/config';

const config = loadConfig();
const CLIENT_ID = config.GOOGLE_OAUTH_CLIENT_ID;
const CLIENT_SECRET = config.GOOGLE_OAUTH_CLIENT_SECRET;
const OWNER_EMAIL = config.OWNER_EMAIL.trim().toLowerCase();
const REDIRECT_URI = 'http://localhost:8123/callback';
const SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'openid', 'email'].join(' ');

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET missing from .env');
  console.error('Follow infra/gcp/oauth-setup.md first.');
  process.exit(1);
}
if (OWNER_EMAIL === 'owner@example.com') {
  console.error('Set OWNER_EMAIL in .env to the Gmail address you are granting.');
  process.exit(1);
}
if (OWNER_EMAIL === config.ASSISTANT_EMAIL.trim().toLowerCase()) {
  console.error('OWNER_EMAIL is the assistant account; use pnpm auth:bot for that mailbox.');
  process.exit(1);
}

const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
const oauthState = randomBytes(32).toString('base64url');
authUrl.searchParams.set('client_id', CLIENT_ID);
authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', SCOPES);
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');
authUrl.searchParams.set('login_hint', OWNER_EMAIL);
// The callback writes a long-lived credential for the owner's whole mailbox.
// Bind it to the browser session that started this flow.
authUrl.searchParams.set('state', oauthState);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', REDIRECT_URI);
  if (url.pathname !== '/callback') {
    res.writeHead(404).end();
    return;
  }
  if (url.searchParams.get('state') !== oauthState) {
    res.writeHead(400).end('invalid OAuth state');
    return;
  }
  const code = url.searchParams.get('code');
  if (!code) {
    res.writeHead(400).end('missing code');
    return;
  }

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
      }),
    });
    const tokens = (await tokenRes.json()) as {
      refresh_token?: string;
      id_token?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenRes.ok || !tokens.refresh_token) {
      throw new Error(
        `token exchange failed: ${tokens.error ?? tokenRes.status} ${tokens.error_description ?? ''} ` +
          '(no refresh_token usually means the consent screen was skipped — remove prior grants and retry)',
      );
    }
    if (!tokens.scope?.split(' ').includes('https://www.googleapis.com/auth/gmail.modify')) {
      throw new Error(
        'Gmail access was not granted — run again and allow Gmail on the consent screen',
      );
    }

    // The token came straight from Google's token endpoint over TLS, so its
    // ID token needs no signature check here. It must name the owner.
    const claims = JSON.parse(
      Buffer.from((tokens.id_token ?? '..').split('.')[1] ?? '', 'base64url').toString() || '{}',
    ) as { email?: string; email_verified?: boolean };
    const signedIn = claims.email?.trim().toLowerCase();
    if (!signedIn || claims.email_verified !== true || signedIn !== OWNER_EMAIL) {
      throw new Error(
        `signed in as ${claims.email ?? 'an unknown account'}, expected ${OWNER_EMAIL} — run again and pick your own account`,
      );
    }

    const env = readFileSync(envPath, 'utf8');
    const line = `OWNER_GMAIL_REFRESH_TOKEN=${tokens.refresh_token}`;
    const next = env.match(/^OWNER_GMAIL_REFRESH_TOKEN=.*$/m)
      ? env.replace(/^OWNER_GMAIL_REFRESH_TOKEN=.*$/m, line)
      : `${env.trimEnd()}\n${line}\n`;
    writeFileSync(envPath, next);

    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<h2>✓ Gmail connected.</h2><p>Refresh token saved to .env — close this tab.</p>');
    console.log(`✓ Gmail refresh token for ${OWNER_EMAIL} written to .env`);
    console.log(
      'Next: store it as the owner-gmail-refresh-token secret and attach it to the agent service (infra/gcp/oauth-setup.md).',
    );
    setTimeout(() => process.exit(0), 200);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end(String(err));
    console.error(String(err));
    setTimeout(() => process.exit(1), 200);
  }
});

server.listen(8123, '127.0.0.1', () => {
  console.log('Open this URL and sign in with your own Google account:\n');
  console.log(authUrl.toString());
  console.log('\nWaiting for the OAuth callback on 127.0.0.1:8123 ...');
});
