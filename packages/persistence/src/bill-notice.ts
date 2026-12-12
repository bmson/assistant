import { z } from 'zod';

export const billNoticeCardId = z.string().regex(/^bill-due:[a-f0-9]{64}$/);
export const billNoticeScope = z
  .object({
    conversationId: z.string().min(1).max(256),
    messageId: z.string().min(1).max(256),
    cardId: billNoticeCardId,
  })
  .strict();
export const billNoticeSnooze = z
  .object({
    operationId: z.uuid(),
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
  })
  .strict();
export const billNoticeSnoozeReceipt = billNoticeSnooze.extend({
  snoozedUntil: z.iso.datetime(),
});
export type BillNoticeScope = z.infer<typeof billNoticeScope>;
export type BillNoticeSnooze = z.infer<typeof billNoticeSnooze>;
export type BillNoticeSnoozeReceipt = z.infer<typeof billNoticeSnoozeReceipt>;
export type BillNoticeState = {
  version: number;
  status: 'active' | 'snoozed';
  remainingMs: number;
  receipt: BillNoticeSnoozeReceipt | null;
};

export const billNoticeSnoozeMs = 24 * 60 * 60 * 1000;
