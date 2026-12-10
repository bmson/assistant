import { describe, expect, it } from 'vitest';
import { isMemoryForgetRequest, memoryForgetReply, parseMemoryForget } from './memory-forget.js';

const request = 'Forget my saved memory about "cobalt stripe".';

describe('explicit saved-memory forget', () => {
  it('accepts one quoted phrase and clarifies incomplete or conditional requests', () => {
    expect(parseMemoryForget(request)).toBe('cobalt stripe');
    expect(parseMemoryForget('Forget the saved note containing “ruled margin”.')).toBe(
      'ruled margin',
    );
    for (const text of [
      'Forget my saved memory.',
      'Forget my saved memory about "cobalt stripe" if it is duplicated.',
      'Forget my saved memory about "cobalt stripe" and "ruled margin".',
    ]) {
      expect(parseMemoryForget(text)).toBeUndefined();
      expect(memoryForgetReply(text, [])?.text).toMatch(/which saved memory/i);
    }
    expect(isMemoryForgetRequest("Don't forget to call Rowan.")).toBe(false);
    expect(isMemoryForgetRequest('Delete my old chats.')).toBe(false);
  });

  it('confirms removal only from the current successful tool result', () => {
    const receipt = {
      toolName: 'memory.forget',
      status: 'succeeded',
      result: { ok: true, outcome: 'forgotten', operationId: 'operation', memoryId: 'memory' },
    };
    expect(memoryForgetReply(request, [receipt])).toMatchObject({
      confirmed: true,
      text: expect.stringContaining('past chats are still available'),
    });
    expect(memoryForgetReply(request, [{ ...receipt, fromCurrentTask: false }])?.confirmed).toBe(
      false,
    );
    expect(
      memoryForgetReply(request, [
        { ...receipt, result: { ok: false, outcome: 'ambiguous_memory' } },
      ]),
    ).toMatchObject({ confirmed: false, text: expect.stringMatching(/more than one/i) });
  });
});
