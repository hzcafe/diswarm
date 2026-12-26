type MemberStatus = (owner: string) => { suspended: number; version: number };
export interface DecisionAccess {
  (owner: string, channel: string, access: 'read' | 'write', message?: string): Promise<boolean | { name: string }>;
  readPosts?: (owner: string, ids: string[]) => Promise<Map<string, string> | null>;
}

export function memberCheckedAccess(status: MemberStatus, access: DecisionAccess): DecisionAccess {
  async function checked<T>(owner: string, denied: T, read: () => Promise<T>): Promise<T> {
    const before = status(owner);
    if (before.suspended) return denied;
    const result = await read();
    return status(owner).version === before.version ? result : denied;
  }
  const guarded: DecisionAccess = (owner, channel, mode, message) =>
    checked(owner, false, () => access(owner, channel, mode, message));
  const batch = access.readPosts;
  if (batch) guarded.readPosts = (owner, ids) => checked(owner, null, () => batch(owner, ids));
  return guarded;
}

export async function inboxAudience(owner: string, channels: Array<{ channel: string }>, access: DecisionAccess, single: DecisionAccess) {
  const batch = channels.length > 1 && access.readPosts;
  const { posts, individual = [] } = Object.groupBy(channels.map(row => row.channel),
    id => batch && !id.startsWith('dm:') ? 'posts' : 'individual');
  const names = new Map<string, string>();
  for (const channel of individual) {
    const allowed = await single(owner, channel, 'read');
    if (allowed) names.set(channel, allowed === true ? channel : allowed.name);
  }
  if (batch && posts) {
    const readable = await batch(owner, posts);
    // Losing forum membership also invalidates earlier chat reads on the same page.
    if (!readable) return '{}';
    for (const [id, name] of readable) names.set(id, name);
  }
  return JSON.stringify(Object.fromEntries(Array.from(names, ([id, name]) => [id, name.normalize('NFKC').toLowerCase()])));
}
