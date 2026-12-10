import {
  projectSensitiveFields,
  type sensitiveDisclosure,
  sensitiveReadResult,
} from '@assistant/persistence';
import type { ModelMessage } from 'ai';

type Scope = ReturnType<typeof sensitiveDisclosure>;

/** Project inherited messages and read results without editing the durable source ledger. */
export function sensitiveAnswerWindow(window: ModelMessage[], scope: Scope): ModelMessage[] {
  const latestUser = window.findLastIndex(({ role }) => role === 'user');
  return window.map((message, index) => {
    if (index === latestUser) return message;
    if (message.role === 'tool') {
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'tool-result') return part;
          const output = part.output;
          if (output.type === 'json' || output.type === 'text') {
            return {
              ...part,
              output: {
                ...output,
                value: sensitiveReadResult(part.toolName, output.value, scope),
              },
            } as typeof part;
          }
          return part;
        }),
      };
    }
    if (typeof message.content === 'string')
      return { ...message, content: scope.text(message.content) };
    return { ...message, content: projectSensitiveFields(message.content, scope) } as ModelMessage;
  });
}
