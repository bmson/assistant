import { createHash, createPublicKey, type KeyObject, sign } from 'node:crypto';
import type { PayrollTransaction } from '@assistant/persistence';
import { SaxesParser } from 'saxes';
import { z } from 'zod';

export class OfxInputError extends Error {}

const day = 86_400_000;
export const MAX_OFX_BYTES = 4 * 1024 * 1024;
const identifier = z.string().trim().min(1).max(255);
export const ofxSelection = z.strictObject({
  institutionOrg: identifier,
  institutionId: identifier,
  bankId: identifier,
  accountNumber: identifier,
  payrollPayeeId: identifier,
  payrollName: identifier,
  usdChargeThresholdMinor: z.number().int().positive().optional(),
});
type Selection = z.infer<typeof ofxSelection>;
type Element = { name: string; text: string; children: Element[] };
type Entry = {
  id: string;
  corrects?: string;
  action?: string;
  amountMinor: number;
  type: string;
  postedAt: string;
  payeeId?: string;
  name?: string;
};

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function ofxGrant(selection: Selection, signingKey: KeyObject) {
  if (signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519')
    throw new OfxInputError('The OFX gateway requires an Ed25519 signing key.');
  const sourceId = digest('ofx-bank', selection.institutionOrg, selection.institutionId);
  return {
    enabled: true,
    publicKey: createPublicKey(signingKey).export({ type: 'spki', format: 'pem' }).toString(),
    sourceId,
    accountId: digest(sourceId, selection.bankId, selection.accountNumber),
    originatorId: digest(sourceId, selection.payrollPayeeId, selection.payrollName),
    ...(selection.usdChargeThresholdMinor
      ? { chargeReview: { currency: 'USD', thresholdMinor: selection.usdChargeThresholdMinor } }
      : {}),
  };
}

function parseXml(xml: string): Element {
  if (Buffer.byteLength(xml) > MAX_OFX_BYTES)
    throw new OfxInputError('OFX export exceeds the size limit.');
  const document: Element = { name: '', text: '', children: [] };
  const stack = [document];
  const top = () => stack.at(-1) ?? document;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('error', () => {
    throw new OfxInputError('Expected a well-formed OFX XML export.');
  });
  parser.on('doctype', () => {
    throw new OfxInputError('OFX exports with document type declarations are unsupported.');
  });
  parser.on('opentag', ({ name }) => {
    if (stack.length > 32) throw new OfxInputError('Unexpected nesting in OFX export.');
    const element = { name, text: '', children: [] };
    top().children.push(element);
    stack.push(element);
  });
  const text = (value: string) => {
    top().text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => stack.pop());
  parser.write(xml).close();
  return child(document, 'OFX');
}

function optionalChild(parent: Element, name: string): Element | undefined {
  const matches = parent.children.filter((element) => element.name === name);
  if (matches.length > 1) throw new OfxInputError(`Ambiguous OFX field ${name}.`);
  return matches[0];
}

function child(parent: Element, name: string): Element {
  const element = optionalChild(parent, name);
  if (!element) throw new OfxInputError(`Missing OFX field ${name}.`);
  return element;
}

function value(parent: Element, name: string): string | undefined {
  const element = optionalChild(parent, name);
  if (!element) return undefined;
  const text = element.text.trim();
  if (element.children.length || !identifier.safeParse(text).success)
    throw new OfxInputError(`Invalid OFX field ${name}.`);
  return text;
}

function required(parent: Element, name: string): string {
  const text = value(parent, name);
  if (text === undefined) throw new OfxInputError(`Missing OFX field ${name}.`);
  return text;
}

function posted(when: string): string {
  const fields =
    /^(\d{4})(\d\d)(\d\d)(?:(\d\d)(\d\d)(\d\d)(?:\.(\d{1,3}))?(?:\[([+-]?\d{1,2}(?:\.\d{1,2})?)(?::[A-Z]{1,8})?\])?)?$/u.exec(
      when,
    );
  if (!fields) throw new OfxInputError('Invalid OFX posted date.');
  const [, year, month, date, hour = '00', minute = '00', second = '00', ms = '0', zone = '0'] =
    fields;
  const iso = `${year}-${month}-${date}T${hour}:${minute}:${second}.${ms.padEnd(3, '0')}Z`;
  const local = new Date(iso);
  const offset = Number(zone) * 60;
  if (
    !Number.isFinite(local.getTime()) ||
    local.toISOString() !== iso ||
    !Number.isInteger(offset) ||
    Math.abs(offset) > 14 * 60
  )
    throw new OfxInputError('Invalid OFX posted date.');
  return new Date(local.getTime() - offset * 60_000).toISOString();
}

function cents(raw: string): number {
  const amount = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/u.exec(raw);
  if (!amount) throw new OfxInputError('Expected a USD amount with at most two decimal places.');
  const [, direction, dollars, fraction = ''] = amount;
  const minor = Number(dollars + fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) throw new OfxInputError('OFX amount is out of range.');
  return direction === '-' ? -minor : minor;
}

function requireSuccess(record: Element): void {
  const status = child(record, 'STATUS');
  if (required(status, 'CODE') !== '0' || required(status, 'SEVERITY') !== 'INFO')
    throw new OfxInputError('The institution did not return a successful OFX statement.');
}

function statementEntries(xml: string, selection: Selection): Entry[] {
  const root = parseXml(xml);
  const signon = child(child(root, 'SIGNONMSGSRSV1'), 'SONRS');
  requireSuccess(signon);
  const institution = child(signon, 'FI');
  if (
    required(institution, 'ORG') !== selection.institutionOrg ||
    required(institution, 'FID') !== selection.institutionId
  )
    throw new OfxInputError('The OFX institution does not match the owner selection.');
  const response = child(child(root, 'BANKMSGSRSV1'), 'STMTTRNRS');
  requireSuccess(response);
  const statement = child(response, 'STMTRS');
  const account = child(statement, 'BANKACCTFROM');
  if (
    required(account, 'BANKID') !== selection.bankId ||
    required(account, 'ACCTID') !== selection.accountNumber ||
    required(account, 'ACCTTYPE') !== 'CHECKING'
  )
    throw new OfxInputError('The OFX checking account does not match the owner selection.');
  if (required(statement, 'CURDEF') !== 'USD')
    throw new OfxInputError('Only USD statements are supported.');
  // STMTTRNP has no durable bank transaction identity and cannot establish posting.
  const rows = optionalChild(statement, 'BANKTRANLIST')?.children ?? [];
  return rows
    .filter(({ name }) => name === 'STMTTRN')
    .map((row) => {
      const corrects = value(row, 'CORRECTFITID');
      const action = value(row, 'CORRECTACTION');
      if (
        Boolean(corrects) !== Boolean(action) ||
        (action && action !== 'REPLACE' && action !== 'DELETE')
      )
        throw new OfxInputError('Invalid OFX correction linkage.');
      if (
        optionalChild(row, 'CURRENCY') ||
        optionalChild(row, 'ORIGCURRENCY') ||
        optionalChild(row, 'REVERSALFITID')
      )
        throw new OfxInputError('Unsupported OFX currency or reversal fields.');
      return {
        id: required(row, 'FITID'),
        corrects,
        action,
        type: required(row, 'TRNTYPE'),
        postedAt: posted(required(row, 'DTPOSTED')),
        amountMinor: cents(required(row, 'TRNAMT')),
        name: value(row, 'NAME'),
        payeeId: value(row, 'PAYEEID'),
      };
    });
}

/** Local shape check only. Return fixed statuses and allowlisted OFX field names. */
export function diagnoseOfxPayrollFields(xml: string) {
  try {
    const root = parseXml(xml);
    const signon = child(child(root, 'SIGNONMSGSRSV1'), 'SONRS');
    const response = child(child(root, 'BANKMSGSRSV1'), 'STMTTRNRS');
    requireSuccess(signon);
    requireSuccess(response);
    const statement = child(response, 'STMTRS');
    const institution = optionalChild(signon, 'FI');
    const account = optionalChild(statement, 'BANKACCTFROM');
    const missing = new Set<string>();
    const check = (node: Element | undefined, fields: readonly string[]) => {
      for (const field of fields) {
        if (!node || !value(node, field)) missing.add(field);
      }
    };
    check(institution, ['ORG', 'FID']);
    check(account, ['BANKID', 'ACCTID', 'ACCTTYPE']);
    check(statement, ['CURDEF']);
    const currency = value(statement, 'CURDEF');
    const accountType = account && value(account, 'ACCTTYPE');
    if ((currency && currency !== 'USD') || (accountType && accountType !== 'CHECKING'))
      return { status: 'unsupported-statement' } as const;

    let foundDeposit = false;
    for (const row of optionalChild(statement, 'BANKTRANLIST')?.children ?? []) {
      if (row.name !== 'STMTTRN') continue;
      const type = value(row, 'TRNTYPE');
      if (!type) missing.add('TRNTYPE');
      if (type !== 'DIRECTDEP' || value(row, 'CORRECTACTION') === 'DELETE') continue;
      const amount = value(row, 'TRNAMT');
      if (!amount) {
        missing.add('TRNAMT');
        continue;
      }
      if (cents(amount) <= 0) continue;
      foundDeposit = true;
      check(row, ['FITID', 'DTPOSTED', 'PAYEEID', 'NAME']);
    }
    if (missing.size) return { status: 'missing-fields', fields: [...missing].sort() } as const;
    return { status: foundDeposit ? 'fields-present' : 'no-posted-direct-deposit' } as const;
  } catch {
    return { status: 'unsupported-statement' } as const;
  }
}

function classification(entry: Entry, selection: Selection): PayrollTransaction['classification'] {
  if (
    entry.type === 'DIRECTDEP' &&
    entry.amountMinor > 0 &&
    entry.name === selection.payrollName &&
    entry.payeeId === selection.payrollPayeeId
  )
    return 'payroll';
  if (selection.usdChargeThresholdMinor && entry.type === 'POS' && entry.amountMinor < 0)
    return 'purchase';
  return 'other';
}

// Resolve every correction before reporting a match or signing anything.
// This also checks unrelated rows for an unsupported or incomplete history.
function currentOfxEntries(files: Iterable<string>, selection: Selection, now: Date) {
  if (!Number.isFinite(now.getTime())) throw new OfxInputError('Invalid observation time.');
  const entries = new Map<string, Entry>();
  const replacements = new Map<string, Entry>();
  for (const xml of files) {
    for (const row of statementEntries(xml, selection)) {
      if (Date.parse(row.postedAt) > now.getTime())
        throw new OfxInputError('Future OFX posting date.');
      const existing = entries.get(row.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row))
        throw new OfxInputError('Conflicting observations for an OFX FITID.');
      if (row.corrects) {
        const sibling = replacements.get(row.corrects);
        if (sibling && sibling.id !== row.id)
          throw new OfxInputError('Conflicting OFX corrections.');
        replacements.set(row.corrects, row);
      }
      entries.set(row.id, row);
    }
  }

  const seen = new Set<string>();
  const resolved = [];
  for (const root of entries.values()) {
    if (root.corrects) continue;
    seen.add(root.id);
    const eligible = (row: Entry) => {
      const kind = classification(row, selection);
      return (
        kind === 'payroll' ||
        (kind === 'purchase' &&
          selection.usdChargeThresholdMinor !== undefined &&
          -row.amountMinor > selection.usdChargeThresholdMinor)
      );
    };
    let current = root;
    let revision = 1;
    let latestPosting = Date.parse(root.postedAt);
    let relevant = eligible(root);
    let withdrawn = false;
    for (let next = replacements.get(root.id); next; next = replacements.get(next.id)) {
      if (withdrawn) throw new OfxInputError('An OFX withdrawal cannot be replaced.');
      seen.add(next.id);
      revision += 1;
      latestPosting = Math.max(latestPosting, Date.parse(next.postedAt));
      withdrawn = next.action === 'DELETE';
      if (!withdrawn) {
        current = next;
        relevant ||= eligible(next);
      }
    }
    const age = now.getTime() - latestPosting;
    if (!relevant || age > (revision === 1 ? 7 : 90) * day) continue;
    resolved.push({ root, current, revision, withdrawn });
  }
  if (seen.size !== entries.size)
    throw new OfxInputError('OFX correction history is missing or cyclic.');
  return resolved;
}

/** Check only the supplied exports and selection. No grant, signature or account access. */
export function diagnoseOfxPayrollSelection(
  files: Iterable<string>,
  selection: Selection,
  now: Date,
) {
  try {
    const resolved = currentOfxEntries(files, selection, now);
    const matched = resolved.some(
      ({ current, withdrawn }) =>
        !withdrawn &&
        classification(current, selection) === 'payroll' &&
        Date.parse(current.postedAt) >= now.getTime() - 7 * day,
    );
    return { status: matched ? 'payroll-match' : 'no-current-match' } as const;
  } catch {
    return { status: 'unsupported-statement' } as const;
  }
}

/** Build latest receipts from bank FITID lineages. Keep prior files through the receipt retention window. */
export function ofxImportRequests(
  files: Iterable<string>,
  selection: Selection,
  signingKey: KeyObject,
  audience: string,
  now: Date,
) {
  const grant = ofxGrant(selection, signingKey);
  return currentOfxEntries(files, selection, now).map(({ root, current, revision, withdrawn }) => {
    const kind = classification(current, selection);
    const row: PayrollTransaction = {
      version: 1,
      audience,
      sourceId: grant.sourceId,
      accountId: grant.accountId,
      originatorId: kind === 'payroll' ? grant.originatorId : 'ofx-other',
      transactionId: digest('ofx-fitid', root.id),
      revision,
      status: withdrawn || current.amountMinor === 0 ? 'reversed' : 'settled',
      classification: kind,
      direction: current.amountMinor < 0 ? 'debit' : 'credit',
      amountMinor: Math.abs(current.amountMinor) || Math.abs(root.amountMinor),
      currency: 'USD',
      observedAt: now.toISOString(),
      postedAt: current.postedAt,
    };
    const bytes = Buffer.from(JSON.stringify(row));
    return {
      action: 'import' as const,
      transaction: {
        payload: bytes.toString('base64url'),
        signature: sign(null, bytes, signingKey).toString('base64url'),
      },
    };
  });
}
