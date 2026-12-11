import { describe, expect, it, vi } from 'vitest';
import { googleDurableEmailObservers } from './durable-email-observers.js';

const OWNER = 'owner@example.com';

const message = {
  id: 'm1',
  threadId: 't1',
  payload: {
    mimeType: 'multipart/mixed',
    parts: [
      {
        mimeType: 'application/pdf',
        filename: 'permission-slip.pdf',
        body: { attachmentId: 'attachment-1', size: 2048 },
      },
    ],
  },
};

function fixture(mailbox: string) {
  const assistantApi = vi.fn(async () => message);
  const ownerApi = vi.fn(async () => message);
  const observers = googleDurableEmailObservers({ api: assistantApi } as never, {
    client: { api: ownerApi } as never,
    address: OWNER,
  });
  const attachments = observers.find(
    (observer) => observer.identity.key === 'google.email-attachments',
  );
  const services = {
    config: { ASSISTANT_MODULES: ['google', 'documents'] },
    persistence: {
      emailSync: { ingestRecord: vi.fn(async () => ({ importance: 4, mailbox })) },
    },
  };
  const prepare = () =>
    attachments?.prepare?.(
      services as never,
      { ingestMode: 'forwarded' } as never,
      { channelMessageId: 'gmail:m1' } as never,
    );
  return { assistantApi, ownerApi, prepare };
}

describe("attachment filing for the owner's own Gmail", () => {
  it("re-reads an owner-mailbox message with the owner's grant", async () => {
    const { assistantApi, ownerApi, prepare } = fixture('Owner@Example.com');

    await expect(prepare()).resolves.toMatchObject({
      kind: 'prepared',
      result: { messageId: 'm1', entries: [{ filename: 'permission-slip.pdf' }] },
    });
    expect(ownerApi).toHaveBeenCalledTimes(1);
    expect(assistantApi).not.toHaveBeenCalled();
  });

  it("re-reads other mail with the assistant's grant", async () => {
    const { assistantApi, ownerApi, prepare } = fixture('assistant@example.com');

    await expect(prepare()).resolves.toMatchObject({ kind: 'prepared' });
    expect(assistantApi).toHaveBeenCalledTimes(1);
    expect(ownerApi).not.toHaveBeenCalled();
  });
});
