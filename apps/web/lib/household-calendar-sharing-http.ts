import type { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';

type Service = ReturnType<typeof createHouseholdCalendarConsentService>;
const path = '/api/household-calendar-sharing';
const attemptName = 'g4_calendar_attempt';
const sessionName = 'g4_calendar_session';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] ?? char,
  );
const field = (form: FormData, name: string) => String(form.get(name) ?? '');
const cookie = (name: string, value: string, path: string, age: number) =>
  `${name}=${value}; Path=${path}; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
const getCookie = (request: Request, name: string) =>
  (request.headers.get('cookie') ?? '')
    .split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(`${name}=`))
    ?.slice(name.length + 1) ?? '';
const decision = (value: string, label: string) =>
  `<button name="action" value="${value}">${label}</button>`;
const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;

export const sharingUsage =
  'Choose what the household owner can see separately in Settings, the agenda, and the scheduled briefing. Caregiver coverage shares busy times for a private comparison with the owner’s Work calendar. Links check your current permission whenever they are opened.';
function page(body: string, status = 200, responseHeaders?: Headers) {
  const resultHeaders = new Headers(responseHeaders ?? headers);
  resultHeaders.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Household Calendar Settings</title><main><h1>Household Calendar Settings</h1>${body}</main></html>`,
    { status, headers: resultHeaders },
  );
}

export function createHouseholdCalendarSharingHandlers(
  service: Service,
  canPreview: () => Promise<boolean>,
) {
  const settings = async (session: string, loadCalendars = false) => {
    const view = await service.participantSettings(session, loadCalendars);
    const grant = view.grant;
    const uses = [
      { use: 'settings', label: 'Settings preview', grant },
      { use: 'agenda', label: 'Agenda', grant: view.agenda },
      { use: 'briefing', label: 'Scheduled briefing', grant: view.briefing },
      { use: 'coverage', label: 'Caregiver coverage', grant: view.coverage },
    ];
    const active = uses.some(({ grant }) => grant !== null);
    const status = grant
      ? `${escapeHtml(grant.label)} · ${grant.visibility === 'busy' ? 'Busy times only' : 'Titles and times'}`
      : 'Off';
    const calendarSelect = (label: string, selected?: string | null) =>
      `<label>${label} <select name="calendar" required><option value="">Choose your calendar</option>${view.calendars
        .map(
          ({ id, label }) =>
            `<option value="${escapeHtml(id)}"${id === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`,
        )
        .join('')}</select></label>`;
    return page(`<p>Signed in as ${escapeHtml(view.account)}</p>
      <p>Sharing: ${status}</p>
      <ul>${uses
        .map(
          ({ use, label, grant }) =>
            `<li>${label} · ${
              grant
                ? `${escapeHtml(grant.label)} · ${grant.visibility === 'busy' ? 'Busy times only' : 'Titles and times'}`
                : 'Off'
            }${
              grant
                ? `<form method="post" action="${path}">
          ${hidden('revision', view.revision)}${hidden('use', use)}
          ${decision('revoke-use', `Stop sharing in ${label.toLowerCase()}`)}
        </form>`
                : ''
            }</li>`,
        )
        .join(
          '',
        )}</ul><p>Household owner: ${escapeHtml(view.audienceEmail)}</p><p>${sharingUsage}</p>
      <form method="post" action="${path}">
        ${hidden('revision', view.revision)}
        ${decision('calendars', 'Choose a calendar')}
        ${active ? decision('off', 'Stop all sharing') : ''}
      </form>
      ${
        view.calendars.length
          ? `<form method="post" action="${path}">
        ${hidden('revision', view.revision)}
        ${calendarSelect('Calendar', view.selectedCalendar)}
        <label>Where to share <select name="use">
          <option value="settings">Settings preview</option>
          <option value="agenda">Agenda</option>
          <option value="briefing">Scheduled briefing</option>
        </select></label>
        <fieldset><legend>What to share</legend>
        <label><input type="radio" name="visibility" value="off" checked> Off</label>
        <label><input type="radio" name="visibility" value="busy"> Busy times only</label>
        <label><input type="radio" name="visibility" value="titles"> Titles and times</label>
        </fieldset>
        <p>Private events appear as Busy. Locations, descriptions and attendees stay private.</p>
        ${decision('save', 'Save sharing')}
      </form>
      <form method="post" action="${path}">
        ${hidden('revision', view.revision)}${hidden('use', 'coverage')}${hidden('visibility', 'busy')}
        ${calendarSelect('Caregiver coverage calendar')}
        ${decision('save', 'Share busy times for caregiver coverage')}
      </form>`
          : loadCalendars
            ? '<p>No calendars owned by this account were found.</p>'
            : ''
      }
    `);
  };
  return {
    async get(request: Request) {
      const url = new URL(request.url);
      const view = url.searchParams.get('view');
      if (view === 'preview' || view === 'agenda' || view === 'briefing') {
        const format = view === 'preview' ? null : url.searchParams.get('format');
        const inCard = format === 'card';
        const statusOnly = format === 'permission';
        if (!(await canPreview()))
          return statusOnly
            ? Response.json({ active: false }, { status: 401, headers })
            : inCard
              ? Response.json({ rows: [] }, { status: 401, headers })
              : page('<p><a href="/settings">Sign in to Settings</a> to view sharing.</p>', 401);
        try {
          if (statusOnly) {
            const active = await service.consumerActive(view, url.searchParams.get('ref') ?? '');
            return Response.json({ active }, { headers });
          }
          const preview =
            view === 'preview'
              ? await service.preview()
              : await service.openConsumer(view, url.searchParams.get('ref') ?? '');
          if (inCard) return Response.json(preview, { headers });
          const body =
            preview.visibility === 'off'
              ? 'Sharing is off.'
              : 'comparison' in preview && preview.comparison === 'work'
                ? preview.rows.length
                  ? 'Work and the shared calendar both show busy. Confirm whether you need coverage for these times.'
                  : 'No overlapping Work and shared busy times were found.'
                : preview.rows.length
                  ? 'Shared calendar times (date or time with offset)'
                  : 'No shared times in this window.';
          return page(
            `<p>${body}</p><ul>${preview.rows
              .map(
                (row) =>
                  `<li>${'title' in row ? `${escapeHtml(String(row.title))} · ` : ''}${escapeHtml(row.start)} to ${escapeHtml(row.end)}</li>`,
              )
              .join('')}</ul><p><a href="/settings">Back to Settings</a></p>`,
          );
        } catch {
          if (statusOnly) return Response.json({ active: false }, { status: 409, headers });
          if (inCard) return Response.json({ rows: [] }, { status: 409, headers });
          return page(
            '<p>Preview unavailable. Refresh to check current sharing.</p><p><a href="/settings">Back to Settings</a></p>',
            409,
          );
        }
      }
      const invitation = url.searchParams.get('invite');
      if (invitation) {
        if (!/^[A-Za-z0-9_-]{43}$/.test(invitation))
          return page('<p>This invitation is unavailable.</p>', 404);
        return page(`<p>${sharingUsage}</p>
          <p>Use the Google account that received the invitation. Signing in leaves sharing off for a new account.</p>
          <form method="post" action="${path}">${hidden('invite', invitation)}
            ${decision('begin', 'Continue with Google')}
          </form>`);
      }
      try {
        return await settings(getCookie(request, sessionName));
      } catch {
        return page(
          `<p>Open your household invitation to choose what to share.</p>
          <form method="post" action="${path}">${decision('verify-withdrawal', 'Sign in to stop sharing')}</form>`,
          401,
        );
      }
    },
    async post(request: Request) {
      if (
        request.headers.get('origin') !== service.origin ||
        !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
      )
        return page('<p>Open Calendar Settings and try again.</p>', 403);
      try {
        const form = await request.formData();
        const action = field(form, 'action');
        if (action === 'begin' || action === 'verify-withdrawal') {
          const result =
            action === 'begin'
              ? await service.begin(field(form, 'invite'))
              : await service.beginWithdrawal();
          const responseHeaders = new Headers(headers);
          responseHeaders.set('Location', result.url);
          responseHeaders.set(
            'Set-Cookie',
            cookie(attemptName, result.attempt, '/api/oauth/google-calendar/callback', 300),
          );
          return new Response(null, { status: 303, headers: responseHeaders });
        }
        const session = getCookie(request, sessionName);
        if (action === 'calendars') return await settings(session, true);
        if (action !== 'save' && action !== 'off' && action !== 'revoke-use')
          return page('<p>Choose a sharing setting.</p>', 400);
        await service.save(
          session,
          field(form, 'revision'),
          action === 'save' ? field(form, 'visibility') : 'off',
          field(form, 'calendar'),
          action === 'off' ? 'all' : field(form, 'use') || 'settings',
        );
        return new Response(null, { status: 303, headers: { ...headers, Location: path } });
      } catch {
        return page(
          `<p>Sharing could not be confirmed.</p><p><a href="${path}">Check current sharing</a></p>`,
          409,
        );
      }
    },
  };
}

export async function completeHouseholdCalendarSignIn(service: Service, request: Request) {
  const responseHeaders = new Headers(headers);
  responseHeaders.append(
    'Set-Cookie',
    cookie(attemptName, '', '/api/oauth/google-calendar/callback', 0),
  );
  try {
    const session = await service.finish(
      getCookie(request, attemptName),
      new URL(request.url).searchParams,
    );
    responseHeaders.append('Set-Cookie', cookie(sessionName, session, path, 30 * 86400));
    responseHeaders.set('Location', path);
    return new Response(null, { status: 303, headers: responseHeaders });
  } catch {
    return page(
      `<p>Sign-in was not confirmed. Reopen your invitation to try again.</p><p><a href="${path}">Check current sharing</a></p>`,
      400,
      responseHeaders,
    );
  }
}
