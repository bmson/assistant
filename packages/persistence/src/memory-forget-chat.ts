import type { OwnerChatWriteOperation, OwnerChatWriteReceipt } from './owner-chat-write.js';

export interface MemoryForgetChatBinding {
  agentId: string;
  memoryId: string;
  content: string;
  contentHash: string;
  expectedVersion: string;
}

export type MemoryForgetChatResult =
  | { outcome: 'forgotten'; memoryId: string }
  | { outcome: 'ambiguous_memory' | 'memory_not_found' | 'stale_target' | 'lookup_unavailable' };

export interface MemoryForgetChatRepository {
  prepareForgetByChat(input: {
    agentId: string;
    selector: string;
  }): Promise<MemoryForgetChatBinding | Exclude<MemoryForgetChatResult, { outcome: 'forgotten' }>>;
  forgetByChat(
    input: { agentId: string; selector: string; binding: MemoryForgetChatBinding },
    operation: OwnerChatWriteOperation,
  ): Promise<OwnerChatWriteReceipt<MemoryForgetChatResult>>;
}

export function isMemoryForgetChatBinding(value: unknown): value is MemoryForgetChatBinding {
  const binding = value as Partial<MemoryForgetChatBinding> | null;
  return Boolean(
    binding &&
      typeof binding.agentId === 'string' &&
      typeof binding.content === 'string' &&
      typeof binding.memoryId === 'string' &&
      typeof binding.contentHash === 'string' &&
      typeof binding.expectedVersion === 'string',
  );
}
