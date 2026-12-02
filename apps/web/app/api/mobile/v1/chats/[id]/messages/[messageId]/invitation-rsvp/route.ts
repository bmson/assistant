import { invitationRsvpChoice, invitationRsvpScope } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { savedInvitationRsvp } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string; messageId: string }> };

async function handle(request: Request, context: Context) {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const { id, messageId } = await context.params;
  const scope = invitationRsvpScope.safeParse({
    conversationId: id,
    messageId,
    signalId: new URL(request.url).searchParams.get('signalId'),
  });
  if (!scope.success)
    return mobileJson({ error: 'Invalid invitation reference.' }, { status: 400 });
  let choice: 'accepted' | 'declined' | undefined;
  if (request.method === 'POST') {
    const body = await readMobileMutationBody(request, ['choice']);
    if (!body.ok) return body.response;
    const parsed = invitationRsvpChoice.safeParse(body.value.choice);
    if (!parsed.success) return mobileJson({ error: 'Choose Accept or Decline.' }, { status: 400 });
    choice = parsed.data;
  }
  try {
    const result = await savedInvitationRsvp(scope.data, choice);
    return result
      ? mobileJson(result)
      : mobileJson({ error: 'This invitation is unavailable.' }, { status: 404 });
  } catch {
    return mobileJson({ error: 'RSVP status could not be confirmed.' }, { status: 503 });
  }
}

export const GET = handle;
export const POST = handle;
