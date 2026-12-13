import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeMobileWorkspaceCursor,
  encodeMobileWorkspaceCursor,
  parseMobileWorkspacePageLimit,
} from './mobile-workspace-pages.js';

describe('mobile workspace page cursors', () => {
  it('round trips a section and owner-bound keyset cursor', () => {
    const ownerId = randomUUID();
    const cursor = {
      version: 1 as const,
      section: 'chats' as const,
      ownerId,
      afterId: randomUUID(),
      updatedAt: '2026-10-07T12:00:00.000Z',
      archived: true,
    };
    const token = encodeMobileWorkspaceCursor(cursor);
    expect(
      decodeMobileWorkspaceCursor(token, { section: 'chats', ownerId, archived: true }),
    ).toEqual(cursor);
  });

  it('rejects a cursor replayed across owners, sections, or archive scopes', () => {
    const ownerId = randomUUID();
    const token = encodeMobileWorkspaceCursor({
      version: 1,
      section: 'chats',
      ownerId,
      afterId: randomUUID(),
      updatedAt: '2026-10-07T12:00:00.000Z',
      archived: false,
    });
    expect(() =>
      decodeMobileWorkspaceCursor(token, {
        section: 'chats',
        ownerId: randomUUID(),
        archived: false,
      }),
    ).toThrow('does not match');
    expect(() => decodeMobileWorkspaceCursor(token, { section: 'skills', ownerId })).toThrow(
      'does not match',
    );
    expect(() =>
      decodeMobileWorkspaceCursor(token, { section: 'chats', ownerId, archived: true }),
    ).toThrow('Invalid chat continuation');
  });

  it('rejects malformed UUID groupings and noncanonical chat timestamps before queries', () => {
    const ownerId = randomUUID();
    const cursor = {
      version: 1 as const,
      section: 'chats' as const,
      ownerId,
      afterId: randomUUID(),
      updatedAt: '2026-10-07T12:00:00.000Z',
      archived: false,
    };
    for (const afterId of ['-'.repeat(36), 'a'.repeat(36), { value: cursor.afterId }]) {
      const token = Buffer.from(JSON.stringify({ ...cursor, afterId })).toString('base64url');
      expect(() =>
        decodeMobileWorkspaceCursor(token, { section: 'chats', ownerId, archived: false }),
      ).toThrow('does not match');
    }
    for (const updatedAt of ['1', '2026-02-30T12:00:00.000Z']) {
      const token = encodeMobileWorkspaceCursor({ ...cursor, updatedAt });
      expect(() =>
        decodeMobileWorkspaceCursor(token, { section: 'chats', ownerId, archived: false }),
      ).toThrow('Invalid chat continuation');
    }
  });

  it('bounds pages and rejects malformed limits', () => {
    expect(parseMobileWorkspacePageLimit(null)).toBe(50);
    expect(parseMobileWorkspacePageLimit('100')).toBe(100);
    for (const value of ['0', '-1', '101', '1.2', '']) {
      expect(() => parseMobileWorkspacePageLimit(value)).toThrow('1–100');
    }
  });

  it('binds import source and workspace-file cursors to their stream and owner', () => {
    const ownerId = randomUUID();
    const sourceToken = encodeMobileWorkspaceCursor({
      version: 1,
      section: 'import-sources',
      ownerId,
      afterId: 'archive-2026-10',
    });
    expect(
      decodeMobileWorkspaceCursor(sourceToken, { section: 'import-sources', ownerId }).afterId,
    ).toBe('archive-2026-10');
    const filesToken = encodeMobileWorkspaceCursor({
      version: 1,
      section: 'import-files',
      ownerId,
      afterId: 'opaque-provider-continuation',
    });
    expect(
      decodeMobileWorkspaceCursor(filesToken, { section: 'import-files', ownerId }).afterId,
    ).toBe('opaque-provider-continuation');
    expect(() =>
      decodeMobileWorkspaceCursor(filesToken, {
        section: 'import-files',
        ownerId: randomUUID(),
      }),
    ).toThrow('does not match');
    expect(() =>
      decodeMobileWorkspaceCursor(filesToken, { section: 'import-sources', ownerId }),
    ).toThrow('does not match');
  });

  it('allows bounded wrapped provider continuations within the mobile cursor envelope', () => {
    const ownerId = randomUUID();
    const opaque = `ey${'x'.repeat(5_300)}`;
    const token = encodeMobileWorkspaceCursor({
      version: 1,
      section: 'import-files',
      ownerId,
      afterId: opaque,
    });
    expect(token.length).toBeLessThanOrEqual(8_192);
    expect(decodeMobileWorkspaceCursor(token, { section: 'import-files', ownerId }).afterId).toBe(
      opaque,
    );
  });
});
