import { createHash } from 'node:crypto';

/** Preserve the existing deterministic ID for the admitted provider message. */
export function firestoreEmailIngestId(channelMessageId: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['email-ingest', channelMessageId]))
    .digest('hex');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
