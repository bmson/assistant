import { payrollRecordView } from '@assistant/persistence';
import { readMobileMutationBody } from '@/lib/mobile-mutation-body';
import { getPayrollSource } from '@/lib/server';
import { isMobileAuthed, mobileJson, mobileUnauthorized } from '@/mobile-auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const recordId = new URL(request.url).searchParams.get('id');
  if (!recordId || !/^[a-f0-9]{64}$/u.test(recordId))
    return mobileJson({ error: 'Invalid payroll record identity.' }, { status: 400 });
  const record = await (await getPayrollSource()).read(recordId);
  return record
    ? mobileJson({ record })
    : mobileJson({ error: 'Payroll record not found.' }, { status: 404 });
}

export async function POST(request: Request): Promise<Response> {
  if (!(await isMobileAuthed(request))) return mobileUnauthorized();
  const body = await readMobileMutationBody(request, ['action', 'grant', 'transaction']);
  if (!body.ok) return body.response;
  const { action, grant, transaction } = body.value;
  const now = new Date();

  if (action === 'configure' && grant !== undefined && transaction === undefined) {
    const saved = await (await getPayrollSource()).configure(grant, now);
    if (!saved) return mobileJson({ error: 'Invalid payroll grant.' }, { status: 400 });
    return mobileJson({
      audience: saved.audience,
      enabled: saved.enabled,
      enabledAt: saved.enabledAt,
      ...(saved.chargeReview ? { chargeReview: saved.chargeReview } : {}),
    });
  }
  if (action === 'disable' && grant === undefined && transaction === undefined) {
    await (await getPayrollSource()).disable(now);
    return mobileJson({ enabled: false });
  }
  if (action === 'import' && grant === undefined && transaction !== undefined) {
    const result = await (await getPayrollSource()).importRevision(transaction, now);
    if ('record' in result)
      return mobileJson(
        { status: result.status, record: payrollRecordView(result.record, null) },
        {
          status: result.status === 'saved' ? 201 : 200,
        },
      );
    return mobileJson(
      { status: result.status },
      { status: result.status === 'invalid' ? 400 : 409 },
    );
  }
  return mobileJson({ error: 'Invalid payroll action.' }, { status: 400 });
}
