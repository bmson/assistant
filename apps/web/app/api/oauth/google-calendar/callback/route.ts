import { getGoogleCalendarConnectionService } from '@/lib/google-calendar-connection-runtime';
import { completeHouseholdCalendarSignIn } from '@/lib/household-calendar-sharing-http';
import { householdCalendarConsentRuntime, householdHandoffSettingsPorts } from '@/lib/server';

export const dynamic = 'force-dynamic';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const message = (body: string, status = 200) => new Response(body, { status, headers });

async function handoffSettings(agentId: string | null) {
  const ports = await householdHandoffSettingsPorts();
  if (!ports || (agentId !== null && agentId !== ports.agentId))
    throw new Error('Sharing unavailable');
  return ports;
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get('state') ?? '';
  if (state.startsWith('d3.') || url.searchParams.has('invite')) {
    try {
      if (state.startsWith('d3.')) {
        const { settings } = await handoffSettings(null);
        const response = await settings.finish({
          state,
          code: url.searchParams.get('code') ?? '',
          cookieHeader: request.headers.get('cookie') ?? '',
        });
        return new Response(
          response.active
            ? 'Your availability and starting address are shared.'
            : 'You stopped sharing for this plan.',
          {
            headers: { ...headers, 'Set-Cookie': response.clearCookie },
          },
        );
      }
      const agentId = url.searchParams.get('handoffOwner') ?? '';
      const invite = url.searchParams.get('invite') ?? '';
      const { settings } = await handoffSettings(agentId);
      // Values interpolated below were authenticated against the scoped link.
      const sharing = await settings.inspect(agentId, invite);
      const time = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      return new Response(
        `<!doctype html><html lang="en"><meta charset="UTF-8"><title>Household driving</title><main>
        <h1>Share availability for a driving plan</h1>
        <p>Share busy times from your primary Google Calendar and one starting address with the owner for this plan. Only busy times are read. Maps uses your address to estimate the drive. Share your primary calendar’s free/busy access with the owner in Google Calendar.</p>
        <p>Availability window (UTC): ${time.formatRange(new Date(sharing.startsAt), new Date(sharing.expiresAt))}.</p>
        <p>${sharing.active ? 'Sharing is on for this plan.' : 'Sharing is off.'}</p>
        <form action="/api/oauth/google-calendar/callback" method="post">
          <input type="hidden" name="handoffOwner" value="${agentId}">
          <input type="hidden" name="invite" value="${invite}">
          <label>Starting address <input required name="origin" maxlength="180" autocomplete="street-address"></label>
          <button type="submit" name="decision" value="share">Confirm sharing with Google</button>
          <button type="submit" name="decision" value="revoke" formnovalidate>Stop sharing</button>
        </form></main></html>`,
        { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } },
      );
    } catch {
      return message(
        'Sharing was not confirmed. Check the invitation and sign in as the invited adult.',
        400,
      );
    }
  }

  try {
    if (state.startsWith('g4.')) {
      const service = await householdCalendarConsentRuntime();
      return service
        ? completeHouseholdCalendarSignIn(service, request)
        : new Response(null, { status: 404, headers });
    }
    const result = await getGoogleCalendarConnectionService().callback(url.searchParams);
    if (result.flowId) {
      const completion = new URL('assistant-oauth://google-calendar/callback');
      completion.searchParams.set('flowId', result.flowId);
      return new Response(null, {
        status: 302,
        headers: { ...headers, Location: completion.href },
      });
    }
    return message(
      'This Calendar connection link is invalid or unavailable. Return to Assistant to check its status.',
      400,
    );
  } catch {
    return message(
      'Calendar connection could not be confirmed. Return to Assistant to check its status.',
      503,
    );
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'))
      return message('Unsupported sharing request.', 415);
    const form = await request.formData();
    const owner = String(form.get('handoffOwner') ?? '');
    const invite = String(form.get('invite') ?? '');
    const decision = form.get('decision');
    const { settings } = await handoffSettings(owner);
    if (
      request.headers.get('origin') !== new URL(settings.link(owner, '')).origin ||
      (decision !== 'share' && decision !== 'revoke')
    )
      return message('Open the sharing invitation and try again.', 403);
    const started = await settings.begin(
      owner,
      invite,
      decision === 'revoke' ? null : form.get('origin'),
    );
    return new Response(null, {
      status: 303,
      headers: { ...headers, Location: started.url, 'Set-Cookie': started.cookie },
    });
  } catch {
    return message('Could not start sharing. Check the invitation.', 400);
  }
}
