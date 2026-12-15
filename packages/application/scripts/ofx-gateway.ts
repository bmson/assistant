import { createPrivateKey } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import {
  diagnoseOfxPayrollFields,
  diagnoseOfxPayrollSelection,
  MAX_OFX_BYTES,
  OfxInputError,
  ofxGrant,
  ofxImportRequests,
  ofxSelection,
} from '../src/ofx-receipts.js';

const imported = z.object({
  status: z.enum(['saved', 'replay', 'stale']),
  record: z.object({
    id: z.string().regex(/^[a-f0-9]{64}$/u),
    revision: z.number().int().positive(),
  }),
});

async function readStatement(path: string) {
  if ((await stat(path)).size > MAX_OFX_BYTES)
    throw new OfxInputError('OFX export exceeds the size limit.');
  return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
}

async function main() {
  const [action, selectionPath, keyPath, audience, ...statementPaths] = process.argv.slice(2);
  if (action === 'diagnose') {
    if (!selectionPath || keyPath) throw new OfxInputError('Usage: ofx-gateway.ts diagnose OFX');
    const xml = await readStatement(selectionPath).catch(() => null);
    console.log(
      JSON.stringify(xml === null ? { status: 'unreadable-file' } : diagnoseOfxPayrollFields(xml)),
    );
    return;
  }
  if (action === 'diagnose-selection') {
    const paths = process.argv.slice(4);
    if (!selectionPath || !paths.length || paths.length > 32)
      throw new OfxInputError(
        'Usage: ofx-gateway.ts diagnose-selection SELECTION OFX... (1–32 exports)',
      );
    const raw = await readStatement(selectionPath).catch(() => null);
    if (raw === null) {
      console.log(JSON.stringify({ status: 'unreadable-file' }));
      return;
    }
    let selection: z.infer<typeof ofxSelection>;
    try {
      selection = ofxSelection.parse(JSON.parse(raw));
    } catch {
      console.log(JSON.stringify({ status: 'invalid-selection' }));
      return;
    }
    const files = [];
    for (const path of paths) {
      const xml = await readStatement(path).catch(() => null);
      if (xml === null) {
        console.log(JSON.stringify({ status: 'unreadable-file' }));
        return;
      }
      files.push(xml);
    }
    console.log(JSON.stringify(diagnoseOfxPayrollSelection(files, selection, new Date())));
    return;
  }
  if (!selectionPath || !keyPath || (action !== 'configure' && action !== 'import'))
    throw new OfxInputError(
      'Usage: ofx-gateway.ts diagnose OFX, diagnose-selection SELECTION OFX..., configure SELECTION KEY, or import SELECTION KEY AUDIENCE OFX...',
    );
  const selection = ofxSelection.safeParse(JSON.parse(await readFile(selectionPath, 'utf8')));
  if (!selection.success) throw new OfxInputError('Invalid OFX owner selection.');
  const signingKey = createPrivateKey(await readFile(keyPath));
  if (action === 'configure') {
    console.log(JSON.stringify({ action, grant: ofxGrant(selection.data, signingKey) }));
    return;
  }
  if (!audience || !statementPaths.length || statementPaths.length > 32)
    throw new OfxInputError('Provide the active grant audience and 1–32 OFX exports.');

  const origin = new URL(process.env.ASSISTANT_OFX_ORIGIN ?? '');
  if (
    (origin.protocol !== 'https:' &&
      (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1')) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new OfxInputError('Use the Assistant HTTPS origin or a local loopback test origin.');
  const token = process.env.ASSISTANT_OFX_OWNER_TOKEN;
  if (!token)
    throw new OfxInputError('Set the installation owner credential in ASSISTANT_OFX_OWNER_TOKEN.');
  const files = [];
  for (const path of statementPaths) files.push(await readStatement(path));

  const requests = ofxImportRequests(files, selection.data, signingKey, audience, new Date());
  const url = new URL('/api/mobile/v1/payroll', origin);
  for (const request of requests) {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!response.ok)
      throw new OfxInputError(`Assistant refused the import (HTTP ${response.status}).`);
    const result = imported.safeParse(await response.json());
    if (!result.success) throw new OfxInputError('Assistant did not return a transaction receipt.');
    const { status, record } = result.data;
    console.log(JSON.stringify({ status, id: record.id, revision: record.revision }));
  }
  if (!requests.length) console.log('No eligible OFX receipts to import.');
}

main().catch((error: unknown) => {
  // Only application-defined messages may be displayed. OS, URL, parser and
  // connection errors can contain a private filename, origin or source data.
  const message =
    error instanceof OfxInputError
      ? error.message
      : 'OFX gateway could not complete the operation.';
  console.error(message);
  process.exitCode = 1;
});
