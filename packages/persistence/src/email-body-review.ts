import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ResolveApprovalInput } from './approvals.js';
import { canonicalJson } from './migration.js';

export const EMAIL_BODY_BINDING = '_emailBodyReview';
export const MAX_EMAIL_BODY_LENGTH = 20_000;

type EmailBodyRequest = {
  tool: 'gmail.send' | 'gmail.create_draft';
  instruction: string;
  body: string;
  rewrite: boolean;
  address?: string;
};

export interface ConfirmedEmailBody {
  recipient: string;
  body: string;
  intent?: 'rewrite' | 'draft';
}

const emailAddress = z.email();

export function isConfirmedEmailAddress(value: string): boolean {
  return emailAddress.safeParse(value).success;
}

export function parseConfirmedEmail(value: unknown): ConfirmedEmailBody | null {
  const fields = record(value);
  const { recipient, body, intent } = fields;
  if (
    typeof recipient !== 'string' ||
    !recipient.trim() ||
    recipient.length > 254 ||
    /[\r\n\0]/.test(recipient) ||
    typeof body !== 'string' ||
    !body.trim() ||
    body.length > MAX_EMAIL_BODY_LENGTH ||
    body.includes('\0') ||
    (intent !== undefined && intent !== 'rewrite' && intent !== 'draft')
  )
    return null;
  return { recipient: recipient.trim(), body, ...(intent ? { intent } : {}) };
}

export function confirmedEmailInstruction(email: ConfirmedEmailBody): string {
  return `${email.intent === 'draft' ? 'Draft' : 'Send'} an email to ${email.recipient}.`;
}

export class EmailRecipientNeedsConfirmation extends Error {}

export function resolveConfirmedEmail(
  email: ConfirmedEmailBody,
  contacts: Array<{ name: unknown; emails: unknown }>,
): ConfirmedEmailBody & { address: string } {
  if (isConfirmedEmailAddress(email.recipient)) return { ...email, address: email.recipient };
  const addresses = new Map<string, string>();
  for (const contact of contacts) {
    if (
      typeof contact.name !== 'string' ||
      contact.name.trim().toLowerCase() !== email.recipient.toLowerCase() ||
      !Array.isArray(contact.emails)
    )
      continue;
    for (const address of contact.emails) {
      if (typeof address === 'string' && isConfirmedEmailAddress(address.trim()))
        addresses.set(address.trim().toLowerCase(), address.trim());
    }
  }
  const first = addresses.values().next().value;
  if (addresses.size !== 1 || !first) throw new EmailRecipientNeedsConfirmation();
  return { ...email, address: first };
}

/** A confirmed field is bound to the current chat trigger. Legacy envelopes still replay. */
export function emailBodyFromChat(
  text: string,
  trigger?: unknown,
): EmailBodyRequest | 'ambiguous' | null {
  const event = record(trigger);
  const payload = record(event.payload);
  if (event.source !== 'chat' || !Object.hasOwn(payload, 'confirmedEmail'))
    return parseEmailBodyRequest(text);
  const fields = record(payload.confirmedEmail);
  const confirmed = parseConfirmedEmail(fields);
  if (!confirmed || typeof fields.address !== 'string' || !isConfirmedEmailAddress(fields.address))
    return 'ambiguous';
  return {
    tool: confirmed.intent === 'draft' ? 'gmail.create_draft' : 'gmail.send',
    body: confirmed.body,
    instruction: confirmedEmailInstruction(confirmed),
    address: fields.address,
    rewrite: confirmed.intent === 'rewrite',
  };
}

/** The surrounding chat can be trimmed. The newline-delimited body cannot. */
export function parseEmailBodyRequest(text: string): EmailBodyRequest | 'ambiguous' | null {
  const opening = /(?:^|\r?\n)Email body \((verbatim|rewrite requested)\):\r?\n/i.exec(text);
  if (!opening) {
    return /(?:^|\n)Email body \((?:verbatim|rewrite requested)\)/i.test(text) ? 'ambiguous' : null;
  }
  const request = text.slice(0, opening.index).trim();
  const action = /^(send|draft) (?:an? )?email\b[^\r\n]*$/i.exec(request);
  const closing = /\r?\nEnd email body\.$/i.exec(text);
  const bodyStart = opening.index + opening[0].length;
  if (!action || !closing || closing.index < bodyStart) return 'ambiguous';
  const body = text.slice(bodyStart, closing.index);
  if (!body.trim() || body.length > MAX_EMAIL_BODY_LENGTH || body.includes('\0')) {
    return 'ambiguous';
  }
  const sending = action[1]?.toLowerCase() === 'send';
  const rewrite = opening[1]?.toLowerCase() === 'rewrite requested';
  if (rewrite && !sending) return 'ambiguous';
  return {
    tool: sending ? 'gmail.send' : 'gmail.create_draft',
    instruction: request,
    body,
    rewrite,
  };
}

export function isEmailApprovalTool(toolName: string | null | undefined): boolean {
  return toolName === 'gmail.send' || toolName === 'gmail.create_draft';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function hasEmailBodyBinding(payload: unknown): boolean {
  return Object.hasOwn(record(payload), EMAIL_BODY_BINDING);
}

export function emailBodyBinding(payload: unknown): { proposed: string | null } | null {
  const value = record(record(payload)[EMAIL_BODY_BINDING]);
  return value.version === 1 &&
    (value.proposed === null ||
      (typeof value.proposed === 'string' &&
        value.proposed.trim() &&
        value.proposed.length <= MAX_EMAIL_BODY_LENGTH &&
        !value.proposed.includes('\0')))
    ? { proposed: value.proposed }
    : null;
}

export interface EmailBodyChoice {
  revision: string;
  choice: 'original' | 'rewrite';
}

export function parseEmailBodyChoice(value: unknown): EmailBodyChoice | null {
  const fields = record(value);
  const { revision, choice } = fields;
  return Object.keys(fields).length === 2 &&
    typeof revision === 'string' &&
    /^[0-9a-f]{64}$/.test(revision) &&
    (choice === 'original' || choice === 'rewrite')
    ? { revision, choice }
    : null;
}

export interface EmailApprovalReview {
  to: string[];
  subject: string;
  body: string;
  attachmentNames: string[];
  revision: string | null;
  requiresChoice: boolean;
  diff: { before: string; after: string; removed: string; added: string } | null;
}

function bodyDiff(before: string, after: string): NonNullable<EmailApprovalReview['diff']> {
  const original = Array.from(before);
  const proposed = Array.from(after);
  let start = 0;
  while (start < original.length && original[start] === proposed[start]) start++;
  let end = 0;
  while (
    end < Math.min(original.length, proposed.length) - start &&
    original[original.length - end - 1] === proposed[proposed.length - end - 1]
  )
    end++;
  return {
    before,
    after,
    removed: original.slice(start, original.length - end).join(''),
    added: proposed.slice(start, proposed.length - end).join(''),
  };
}

function emailRevision(approvalId: string, payload: unknown): string {
  return createHash('sha256')
    .update(canonicalJson([approvalId, payload]))
    .digest('hex');
}

/** Only email content crosses the approval presentation boundary. */
export function projectEmailApproval(
  approvalId: string,
  payload: unknown,
  resolutionPayload?: unknown,
): EmailApprovalReview {
  const source = record(payload);
  const chosen = resolutionPayload == null ? source : record(resolutionPayload);
  const body = typeof chosen.body === 'string' ? chosen.body : '';
  const original = typeof source.body === 'string' ? source.body : '';
  const binding = emailBodyBinding(source);
  const proposed = binding?.proposed ?? null;
  const attachmentNames = Array.isArray(chosen.attachments)
    ? chosen.attachments.flatMap((attachment) => {
        const path = record(attachment).workspacePath;
        return typeof path === 'string' ? [path.split('/').pop() ?? ''] : [];
      })
    : [];
  return {
    to: Array.isArray(chosen.to)
      ? chosen.to.filter((value): value is string => typeof value === 'string')
      : [],
    subject: typeof chosen.subject === 'string' ? chosen.subject : '',
    body,
    attachmentNames,
    revision: binding ? emailRevision(approvalId, source) : null,
    requiresChoice: hasEmailBodyBinding(source),
    diff: proposed !== null && proposed !== original ? bodyDiff(original, proposed) : null,
  };
}

/** Run under the approval transaction. Only the persisted alternatives may execute. */
export function resolveEmailBodyReview(
  input: ResolveApprovalInput,
  approvalId: string,
  payload: unknown,
  linked: { toolName: unknown; args: unknown },
): { ok: true; resolutionPayload: Record<string, unknown> | null } | { ok: false; reason: string } {
  const email = linked.toolName === 'gmail.send';
  const bound = email && (hasEmailBodyBinding(payload) || hasEmailBodyBinding(linked.args));
  if (!bound && !input.emailBodyChoice) {
    return { ok: true, resolutionPayload: input.editedPayload ?? null };
  }
  if (
    bound &&
    input.decision === 'denied' &&
    !input.emailBodyChoice &&
    !input.editedPayload &&
    !input.policy
  ) {
    return { ok: true, resolutionPayload: null };
  }
  const binding = emailBodyBinding(payload);
  const selection = parseEmailBodyChoice(input.emailBodyChoice);
  if (
    !bound ||
    !binding ||
    !selection ||
    input.policy ||
    input.editedPayload !== undefined ||
    input.decision !== 'approved' ||
    input.via !== 'web' ||
    !input.expectedAgentId ||
    input.approvalId !== approvalId ||
    selection.revision !== emailRevision(approvalId, payload) ||
    canonicalJson(linked.args) !== canonicalJson(payload) ||
    (selection.choice === 'rewrite' && binding.proposed === null)
  )
    return { ok: false, reason: 'Open the email approval again and choose the wording to send.' };
  const source = record(payload);
  return {
    ok: true,
    resolutionPayload:
      selection.choice === 'original' ? null : { ...source, body: binding.proposed },
  };
}
