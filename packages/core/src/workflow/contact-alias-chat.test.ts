import { describe, expect, it } from 'vitest';
import {
  contactAliasReply,
  parseContactAliasEdit,
  parseContactAliasRead,
} from './contact-alias-chat.js';

describe('explicit saved-alias requests', () => {
  it('keeps ordered first spelling and requires an explicit clear', () => {
    expect(
      parseContactAliasEdit('Replace saved aliases for Mira Vale with Mimi, M. Vale, mimi.'),
    ).toEqual({
      subject: 'Mira Vale',
      aliases: ['Mimi', 'M. Vale'],
    });
    expect(parseContactAliasEdit('Clear saved aliases for Mira Vale.')).toEqual({
      subject: 'Mira Vale',
      aliases: [],
    });
    expect(parseContactAliasEdit('Replace saved aliases for Mira Vale.')).toBeUndefined();
    expect(
      parseContactAliasEdit('Replace saved aliases for Mira Vale with Mira Vale.'),
    ).toBeUndefined();
    expect(
      parseContactAliasEdit(
        'Replace saved aliases for Mira Vale with Mimi and clear Rowan’s aliases.',
      ),
    ).toBeUndefined();
    expect(parseContactAliasRead('What are the saved aliases for Mira Vale?')).toEqual({
      subject: 'Mira Vale',
    });
  });

  it('uses only the current exact saved list', () => {
    const request = 'What are the saved aliases for Mira Vale?';
    const receipt = {
      toolName: 'contacts.aliases',
      status: 'succeeded',
      result: {
        outcome: 'found',
        contact: { id: 'id', name: 'Mira Vale', aliases: ['Mimi', 'M. Vale'] },
      },
    };
    expect(contactAliasReply(request, [receipt])?.text).toBe(
      'Saved aliases for Mira Vale:\n- Mimi\n- M. Vale',
    );
    expect(contactAliasReply(request, [{ ...receipt, fromCurrentTask: false }])?.confirmed).toBe(
      false,
    );
  });
});
