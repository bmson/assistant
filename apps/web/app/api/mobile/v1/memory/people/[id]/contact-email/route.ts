import {
  type ContactImportRouteContext,
  readContactField,
  saveContactField,
} from '@/lib/mobile-contact-import';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: ContactImportRouteContext): Promise<Response> {
  return readContactField('email', request, context);
}

export async function POST(
  request: Request,
  context: ContactImportRouteContext,
): Promise<Response> {
  return saveContactField('email', request, context);
}
