import type { createHouseholdMailConsentService } from '@assistant/application/household-mail-consent';
import { readBoundedFormData } from '@assistant/application/http-body';

export const mailSharingPath = '/api/household-mail-sharing';
const attemptCookie = 'household_mail_attempt';
const sessionCookie = 'household_mail_session';
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com; base-uri 'none'",
};
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );
function page(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Household mail sharing</title><main><h1>Household mail sharing</h1>${body}</main></html>`,
    { status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } },
  );
}
const cookie = (key: string, value: string, age: number) =>
  `${key}=${value}; Path=${mailSharingPath}; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
const readCookie = (request: Request, key: string) =>
  (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${key}=`))
    ?.slice(key.length + 1) ?? '';
const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const button = (action: string, text: string) =>
  `<button name="action" value="${action}">${text}</button>`;
const form = (content: string) =>
  `<form method="post" action="${mailSharingPath}">${content}</form>`;
function redirect(location: string, ...cookies: string[]) {
  const responseHeaders = new Headers({ ...headers, Location: location });
  for (const value of cookies) responseHeaders.append('Set-Cookie', value);
  return new Response(null, { status: 303, headers: responseHeaders });
}

export function householdMailSharingHandlers(
  service: ReturnType<typeof createHouseholdMailConsentService>,
  canView: () => Promise<boolean>,
  schoolAddonEnabled: boolean,
) {
  const participant = async (session: string, choose = false) => {
    const view = await service.participantSettings(session, choose);
    const revision = hidden('revision', view.revision);
    const labelPicker = (title: string, selected: string | null) =>
      `<label>${title}<select name="label" required><option value="">Choose a label</option>${view.labels
        .map(
          ({ id, name }) =>
            `<option value="${escapeHtml(id)}"${id === selected ? ' selected' : ''}>${escapeHtml(name)}</option>`,
        )
        .join('')}</select></label>`;
    const schoolControls =
      schoolAddonEnabled || view.schoolLabel
        ? `<h2>School form deadlines</h2>
         <p>${view.schoolLabel ? 'School deadline review is on.' : 'School deadline review is off.'}</p>
         <p>When you choose Share form deadline on an open Gmail message with your selected label, the household owner can see the form name and due date in Settings.</p>
         ${view.schoolLabel ? form(revision + button('revoke-school', 'Stop sharing school deadlines')) : ''}
         ${
           schoolAddonEnabled && choose && view.labels.length
             ? form(
                 revision +
                   hidden('use', 'school-deadline-review') +
                   labelPicker('School label', view.schoolLabel) +
                   button('approve-school', 'Allow school deadline review'),
               )
             : ''
         }`
        : '';
    return page(`<p>Signed in as ${escapeHtml(view.account)}</p>
      <p>Household owner: ${escapeHtml(view.audience)}</p>
      <p>${view.sharing ? 'Sharing unread count in owner Settings' : 'Sharing is off'}</p>
      <p>Choose a dedicated label for household logistics. The owner sees only the unread count in Settings.</p>
      <p>The unread count uses mailbox metadata for the selected label. Chat and briefings stay off.</p>
      ${view.canChoose ? form(button('labels', 'Choose a label')) : ''}
      ${view.sharing || view.canChoose ? form(revision + button('off', 'Stop sharing and disconnect')) : ''}
      ${
        choose
          ? view.labels.length
            ? form(
                revision +
                  labelPicker('Household logistics label', view.selectedLabel) +
                  button('approve', 'Share unread count in owner Settings'),
              )
            : '<p>No user-created labels available.</p>'
          : ''
      }
      ${schoolControls}`);
  };
  return {
    async get(request: Request) {
      const query = new URL(request.url).searchParams;
      if (query.has('code') || query.has('error') || query.has('state')) {
        try {
          const session = await service.finish(readCookie(request, attemptCookie), query);
          return redirect(
            mailSharingPath,
            cookie(attemptCookie, '', 0),
            cookie(sessionCookie, session, 86400),
          );
        } catch {
          const response = page(
            '<p>Sign-in could not be confirmed. Reopen your invitation to try again.</p>',
            400,
          );
          response.headers.set('Set-Cookie', cookie(attemptCookie, '', 0));
          return response;
        }
      }
      const invitation = query.get('invite');
      if (invitation)
        return /^[A-Za-z0-9_-]{43}$/.test(invitation)
          ? page(
              '<p>Use the invited Google account. Signing in keeps sharing off until you choose a label and approve.</p>' +
                form(hidden('invite', invitation) + button('begin', 'Continue with Google')),
            )
          : page('<p>This invitation is unavailable.</p>', 404);
      try {
        return await participant(readCookie(request, sessionCookie));
      } catch {
        return page(
          '<p>Open your invitation to set up sharing.</p>' +
            form(button('verify-withdrawal', 'Sign in to stop sharing')),
          401,
        );
      }
    },
    async post(request: Request) {
      if (
        request.headers.get('origin') !== service.origin ||
        !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
      )
        return page('<p>Open sharing settings and try again.</p>', 403);
      const parsed = await readBoundedFormData(request, 8_192, 5_000);
      if (!parsed.ok) return page('<p>Invalid sharing request.</p>', parsed.status);
      const field = (name: string) => {
        const value = parsed.value.get(name);
        return typeof value === 'string' ? value : '';
      };
      const action = field('action');
      if (['count', 'permission', 'school-forms', 'school-permission'].includes(action)) {
        if (!(await canView()))
          return Response.json({ state: 'unavailable' }, { status: 401, headers });
        try {
          const result =
            action === 'count'
              ? await service.count()
              : action === 'school-forms'
                ? await service.schoolForms()
                : {
                    state: await service.permission(
                      field('ref'),
                      action === 'school-permission' ? 'school' : 'count',
                    ),
                  };
          return Response.json(result, { headers });
        } catch {
          return Response.json({ state: 'unavailable' }, { status: 409, headers });
        }
      }
      try {
        if (action === 'begin' || action === 'verify-withdrawal') {
          const result =
            action === 'begin'
              ? await service.begin(field('invite'))
              : await service.beginWithdrawal();
          return redirect(result.url, cookie(attemptCookie, result.attempt, 300));
        }
        const session = readCookie(request, sessionCookie);
        if (action === 'labels') return await participant(session, true);
        if (action === 'approve-school' && schoolAddonEnabled) {
          await service.approveSchoolSharing(
            session,
            field('revision'),
            field('label'),
            field('use'),
          );
          return redirect(mailSharingPath);
        }
        if (action === 'revoke-school') {
          await service.revokeSchoolSharing(session, field('revision'));
          return redirect(mailSharingPath);
        }
        if (action !== 'approve' && action !== 'off')
          return page('<p>Choose a sharing action.</p>', 400);
        const next = await service.change(session, field('revision'), action, field('label'));
        return redirect(mailSharingPath, cookie(sessionCookie, next, 86400));
      } catch {
        return page(
          '<p>Sharing could not be confirmed.</p><p><a href="/api/household-mail-sharing">Check current sharing</a></p>',
          409,
        );
      }
    },
  };
}
