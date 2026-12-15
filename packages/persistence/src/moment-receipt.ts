import { createHash } from 'node:crypto';

export function momentReceiptId(agentId: string, momentKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([agentId, momentKey]))
    .digest('hex');
}
