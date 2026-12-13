import { z } from 'zod';

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const PAYMENT_HOST = new RegExp(`^(?:${DNS_LABEL}\\.)+[a-z]{2,63}$`);
const PAYMENT_PATH = /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?)?$/u;

export const billPaymentPageCardId = z
  .string()
  .regex(/^bill-due:[a-f0-9]{64}(?::due-day:\d{4}-\d{2}-\d{2})?$/u);

export const billPaymentPageSchema = z
  .object({
    host: z.string().max(253).regex(PAYMENT_HOST),
    url: z.string().max(512),
  })
  .strict()
  .refine(({ host, url }) => {
    const origin = `https://${host}`;
    if (!url.startsWith(origin)) return false;
    const path = url.slice(origin.length);
    return PAYMENT_PATH.test(path);
  });

export type BillPaymentPage = z.infer<typeof billPaymentPageSchema>;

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
