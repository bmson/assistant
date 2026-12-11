export type OwnerWorkKind = 'goal' | 'mission';

export interface OwnerWorkRequest {
  action: 'status' | 'cancel';
  kind: OwnerWorkKind;
  name: string;
}

export interface OwnerWorkRecord {
  id: string;
  name: string;
  status: string;
}

export function parseOwnerWorkRequest(text: string): OwnerWorkRequest | undefined {
  const match =
    /^\s*(?:(?:can|could|would) you\s+)?(?:please\s+)?(cancel|stop|(?:what(?: is|'s) the |show me the )status of)\s+(.+?)[.!?]?\s*$/i.exec(
      text,
    );
  if (!match) return;
  const target = match[2]?.replace(/^(?:my|the)\s+/i, '') ?? '';
  const trailing = /^(.+?)\s+(goal|mission)$/i.exec(target);
  const leading = /^(goal|mission)\s+(.+)$/i.exec(target);
  const kind = (trailing?.[2] ?? leading?.[1])?.toLowerCase();
  const name = (trailing?.[1] ?? leading?.[2] ?? '')
    .replace(/^(?:"([^"]+)"|“([^”]+)”)$/, '$1$2')
    .trim();
  if ((kind !== 'goal' && kind !== 'mission') || !name || name.length > 200) return;
  return { action: /^(?:cancel|stop)$/i.test(match[1] ?? '') ? 'cancel' : 'status', kind, name };
}

export function ownerWorkTool(request: OwnerWorkRequest) {
  return request.action === 'cancel' ? 'tasks.cancel_work' : 'tasks.work_status';
}
