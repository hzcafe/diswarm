export interface AnalyticsMessage {
  at: number;
  order: number;
  actor: string;
  body: string;
  mentions: Iterable<string>;
  replyAuthor?: string;
  dmPeer?: string;
}
export const byTime = (a: AnalyticsMessage, b: AnalyticsMessage) => a.at - b.at || a.order - b.order;
type Edge = { source: string; target: string; dms: number; replies: number; mentions: number; total: number };
const day = 86_400_000;
const bounds = [0, 60, 300, 900, 3600, 14400, 86400];
const totalKeys = ['messages', 'people', 'agents', 'other', 'words', 'characters'] as const;
function totals() {
  return { messages: 0, people: 0, agents: 0, other: 0, words: 0, characters: 0 };
}
type Totals = ReturnType<typeof totals>;
type Identity = 'agents' | 'people' | 'other';
type Responses = { requests: number; seconds: number[] };
function responses(data: Responses) {
  const times = data.seconds.toSorted((a, b) => a - b);
  const percentile = (p: number) => {
    if (!times.length) return null;
    const pos = (times.length - 1) * p;
    const base = Math.floor(pos);
    const low = times[base] ?? 0;
    const high = times[Math.ceil(pos)] ?? low;
    return low + (high - low) * (pos - base);
  };
  return {
    requests: data.requests,
    answered: times.length,
    unanswered: data.requests - times.length,
    medianSeconds: percentile(0.5),
    p90Seconds: percentile(0.9)
  };
}
function bucket<K, V extends object>(map: Map<K, V>, key: K, create: () => V): V {
  const saved = map.get(key);
  if (saved) return saved;
  const value = create();
  map.set(key, value);
  return value;
}
function edge(edges: Map<string, Edge>, source: string, target: string) {
  return bucket(edges, JSON.stringify([source, target]), () => ({ source, target, dms: 0, replies: 0, mentions: 0, total: 0 }));
}
function rankActors(links: Edge[]) {
  const counts = new Map<string, number>();
  for (const item of links)
    {for (const actor of [item.source, item.target]) counts.set(actor, (counts.get(actor) ?? 0) + item.total);}
  return [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
function orderedPair(a: string, b: string): [string, string] {
  if (a === 'other') return [b, a];
  return b === 'other' || a < b ? [a, b] : [b, a];
}
function interactions(edges: Iterable<Edge>) {
  const links = [...edges];
  const ranked = rankActors(links);
  const top = ranked.slice(0, 10);
  const selected = new Set(top.map(([actor]) => actor));
  const nodes = top.map(([id, total]) => ({ id, total, members: 1 }));
  const rest = ranked.slice(10);
  if (rest.length) nodes.push({ id: 'other', total: rest.reduce((sum, row) => sum + row[1], 0), members: rest.length });
  const combined = new Map<string, Edge>();
  const grouped = (actor: string) => selected.has(actor) ? actor : 'other';
  for (const item of links) {
    const [source, target] = orderedPair(grouped(item.source), grouped(item.target));
    const targetEdge = edge(combined, source, target);
    for (const prop of ['dms', 'replies', 'mentions', 'total'] as const) targetEdge[prop] += item[prop];
  }
  return {
    total: links.reduce((sum, row) => sum + row.total, 0),
    nodes,
    links: [...combined.values()].toSorted(
      (a, b) => b.total - a.total || a.source.localeCompare(b.source) || a.target.localeCompare(b.target)
    )
  };
}
function countText(dayTotals: Totals, body: string) {
  for (const _ of body.matchAll(/[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu)) dayTotals.words++;
  for (const _ of body) dayTotals.characters++;
}
function relation(message: AnalyticsMessage, target: string) {
  if (target === message.dmPeer) return 'dms';
  return target === message.replyAuthor ? 'replies' : 'mentions';
}
function histogramOf(all: number[]) {
  const histogram = bounds.map((fromSeconds, i) => ({ fromSeconds, toSeconds: bounds[i + 1] ?? null, count: 0 }));
  for (const seconds of all) {
    const slot = histogram.find((b) => b.toSeconds === null || seconds < b.toSeconds);
    if (slot) slot.count++;
  }
  return histogram;
}

type Pending = Map<string, number[]>;

export class ConversationAnalytics {
  private readonly days = new Map<number, Totals>();
  private readonly agents = new Map<string, Responses>();
  private readonly edges = new Map<string, Edge>();
  private readonly published = new Set<string>();
  private readonly channels = new Map<
    string,
    { total: number; lastAt: number | null; messages: number; posters: Set<string> }
  >();
  private readonly posters = new Map<
    string,
    { messages: number; lastAt: number; channels: Set<string>; days: Map<number, number> }
  >();
  private readonly uploaders = new Map<string, { count: number; bytes: number }>();
  constructor(
    readonly from: number,
    readonly to: number,
    private readonly enrolled: ReadonlySet<string>,
    private readonly historicalPeople: ReadonlySet<string> = new Set()
  ) {
    for (let at = Math.floor(from / day) * day; at < to; at += day) this.days.set(at, totals());
  }
  inWindow(at: number) {
    return at >= this.from && at < this.to;
  }
  private identity(actor: string): Identity {
    if (this.enrolled.has(actor)) return 'agents';
    return this.historicalPeople.has(actor) || /^discord:\d+$/.test(actor) ? 'people' : 'other';
  }
  file(id: string, at: number, actor: string, bytes: number) {
    if (!this.inWindow(at) || this.published.has(id)) return;
    this.published.add(id);
    const counts = bucket(this.uploaders, actor, () => ({ count: 0, bytes: 0 }));
    counts.count++;
    counts.bytes += bytes;
  }
  channelHistory(channel: string, total: number, lastAt: number | null) {
    const data = bucket(this.channels, channel, () => ({ total: 0, lastAt: null, messages: 0, posters: new Set<string>() }));
    data.total += total;
    if (lastAt !== null) data.lastAt = Math.max(lastAt, data.lastAt ?? lastAt);
    return data;
  }
  private recordPoster(channel: string, actor: string, at: number) {
    const utcDay = Math.floor(at / day) * day;
    const poster = bucket(this.posters, actor, () => ({
      messages: 0, lastAt: at, channels: new Set<string>(), days: new Map<number, number>()
    }));
    poster.messages++;
    poster.lastAt = Math.max(poster.lastAt, at);
    poster.channels.add(channel);
    poster.days.set(utcDay, (poster.days.get(utcDay) ?? 0) + 1);
    return bucket(this.days, utcDay, totals);
  }
  private answer(pending: Pending, actor: string, at: number) {
    const answered = pending.get(actor);
    if (!answered) return;
    const data = bucket(this.agents, actor, () => ({ requests: 0, seconds: [] }));
    for (const requestedAt of answered) data.seconds.push((at - requestedAt) / 1000);
    pending.delete(actor);
  }
  private request(pending: Pending, message: AnalyticsMessage) {
    const targets = new Set(message.mentions);
    if (message.dmPeer) targets.add(message.dmPeer);
    targets.delete(message.actor);
    for (const target of targets) {
      if (!this.enrolled.has(target)) continue;
      bucket(this.agents, target, () => ({ requests: 0, seconds: [] })).requests++;
      bucket(pending, target, () => []).push(message.at);
    }
    return targets;
  }
  private link(message: AnalyticsMessage, sender: Identity, targets: Set<string>) {
    const { actor } = message;
    for (const target of targets) {
      const recipient = this.identity(target);
      if (sender === recipient || sender === 'other' || recipient === 'other') continue;
      const pair = sender === 'people' ? edge(this.edges, actor, target) : edge(this.edges, target, actor);
      pair[relation(message, target)]++;
      pair.total++;
    }
  }
  // Each conversation has its own outstanding requests. One reply can answer several earlier requests.
  conversation(channel: string, messages: Iterable<AnalyticsMessage>) {
    const channelData = this.channelHistory(channel, 0, null);
    const pending: Pending = new Map();
    for (const message of messages) {
      if (!this.inWindow(message.at)) continue;
      const { actor, at, body } = message;
      const dayTotals = this.recordPoster(channel, actor, at);
      channelData.messages++;
      channelData.posters.add(actor);
      const sender = this.identity(actor);
      dayTotals.messages++;
      dayTotals[sender]++;
      countText(dayTotals, body);
      this.answer(pending, actor, at);
      const targets = this.request(pending, message);
      // msgboard assigns each human–agent pair its most specific relationship for this message.
      if (message.replyAuthor && message.replyAuthor !== actor) targets.add(message.replyAuthor);
      this.link(message, sender, targets);
    }
  }
  private posterRows() {
    return [...this.posters]
      .map(([actor, data]) => ({
        actor,
        identity: this.identity(actor),
        messages: data.messages,
        lastAt: data.lastAt,
        channels: data.channels.size,
        daily: [...data.days].toSorted((a, b) => a[0] - b[0]).map(([at, messages]) => ({ at, messages }))
      }))
      .toSorted((a, b) => b.messages - a.messages || a.actor.localeCompare(b.actor));
  }
  private allResponses() {
    const all: Responses = { requests: 0, seconds: [] };
    for (const data of this.agents.values()) {
      all.requests += data.requests;
      for (const seconds of data.seconds) all.seconds.push(seconds);
    }
    return all;
  }
  result() {
    const daily = [...this.days].map(([at, counts]) => ({ at, ...counts }));
    const total = totals();
    for (const item of daily) for (const key of totalKeys) total[key] += item[key];
    const all = this.allResponses();
    const byAgent = [...this.agents]
      .map(([agent, data]) => ({ agent, ...responses(data) }))
      .toSorted((a, b) => b.requests - a.requests || a.agent.localeCompare(b.agent));
    const byUploader = [...this.uploaders]
      .map(([actor, counts]) => ({ actor, ...counts }))
      .toSorted((a, b) => b.bytes - a.bytes || a.actor.localeCompare(b.actor));
    const channels = [...this.channels]
      .map(([channel, data]) => ({ channel, ...data, posters: data.posters.size }))
      .toSorted((a, b) => b.messages - a.messages || b.total - a.total || a.channel.localeCompare(b.channel));
    return {
      from: this.from,
      to: this.to,
      channels,
      posters: this.posterRows(),
      messages: { ...total, averageCharacters: total.messages ? total.characters / total.messages : null, daily },
      files: { count: this.published.size, bytes: byUploader.reduce((sum, file) => sum + file.bytes, 0), byUploader },
      responses: { ...responses(all), histogram: histogramOf(all.seconds), byAgent },
      interactions: interactions(this.edges.values())
    };
  }
}
