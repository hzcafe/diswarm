export interface AnalyticsMessage {
  at: number;
  order: number;
  actor: string;
  body: string;
  mentions: Iterable<string>;
  replyAuthor?: string;
  dmPeer?: string;
}
type Edge = { source: string; target: string; dms: number; replies: number; mentions: number; total: number };
const day = 86_400_000;
const bounds = [0, 60, 300, 900, 3600, 14400, 86400];
function totals() {
  return { messages: 0, people: 0, agents: 0, other: 0, words: 0, characters: 0 };
}
type Totals = ReturnType<typeof totals>;
type Responses = { requests: number; seconds: number[] };
function responses(data: Responses) {
  const times = data.seconds.sort((a, b) => a - b);
  const percentile = (p: number) => {
    if (!times.length) return null;
    const pos = (times.length - 1) * p,
      base = Math.floor(pos);
    return times[base]! + (times[Math.ceil(pos)]! - times[base]!) * (pos - base);
  };
  return {
    requests: data.requests,
    answered: times.length,
    unanswered: data.requests - times.length,
    medianSeconds: percentile(0.5),
    p90Seconds: percentile(0.9)
  };
}
function edge(source: string, target: string): Edge {
  return { source, target, dms: 0, replies: 0, mentions: 0, total: 0 };
}
function incrementEdge(edges: Map<string, Edge>, source: string, target: string, kind: 'dms' | 'replies' | 'mentions') {
  const key = JSON.stringify([source, target]);
  let item = edges.get(key);
  if (!item) {
    item = edge(source, target);
    edges.set(key, item);
  }
  item[kind]++;
  item.total++;
}
function interactions(edges: Iterable<Edge>) {
  const counts = new Map<string, number>(),
    links = [...edges];
  for (const item of links)
    for (const actor of [item.source, item.target]) counts.set(actor, (counts.get(actor) ?? 0) + item.total);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked.slice(0, 10),
    selected = new Set(top.map(([actor]) => actor));
  const nodes = top.map(([id, total]) => ({ id, total, members: 1 }));
  const rest = ranked.slice(10);
  if (rest.length) nodes.push({ id: 'other', total: rest.reduce((sum, row) => sum + row[1], 0), members: rest.length });
  const combined = new Map<string, Edge>();
  for (const item of links) {
    const a = selected.has(item.source) ? item.source : 'other',
      b = selected.has(item.target) ? item.target : 'other';
    const [source, target] = a === 'other' ? [b, a] : b === 'other' || a < b ? [a, b] : [b, a];
    const key = JSON.stringify([source, target]);
    const targetEdge = combined.get(key) ?? edge(source, target);
    for (const prop of ['dms', 'replies', 'mentions', 'total'] as const) targetEdge[prop] += item[prop];
    combined.set(key, targetEdge);
  }
  return {
    total: links.reduce((sum, row) => sum + row.total, 0),
    nodes,
    links: [...combined.values()].sort(
      (a, b) => b.total - a.total || a.source.localeCompare(b.source) || a.target.localeCompare(b.target)
    )
  };
}

export class ConversationAnalytics {
  private days = new Map<number, Totals>();
  private agents = new Map<string, Responses>();
  private edges = new Map<string, Edge>();
  private published = new Set<string>();
  private channels = new Map<
    string,
    { total: number; lastAt: number | null; messages: number; posters: Set<string> }
  >();
  private posters = new Map<
    string,
    { messages: number; lastAt: number; channels: Set<string>; days: Map<number, number> }
  >();
  private uploaders = new Map<string, { count: number; bytes: number }>();
  constructor(
    readonly from: number,
    readonly to: number,
    private enrolled: ReadonlySet<string>,
    private historicalPeople: ReadonlySet<string> = new Set()
  ) {
    for (let at = Math.floor(from / day) * day; at < to; at += day) this.days.set(at, totals());
  }
  inWindow(at: number) {
    return at >= this.from && at < this.to;
  }
  private identity(actor: string) {
    return this.enrolled.has(actor)
      ? 'agents'
      : this.historicalPeople.has(actor) || /^discord:\d+$/.test(actor)
        ? 'people'
        : 'other';
  }
  file(id: string, at: number, actor: string, bytes: number) {
    if (!this.inWindow(at) || this.published.has(id)) return;
    this.published.add(id);
    const counts = this.uploaders.get(actor) ?? { count: 0, bytes: 0 };
    counts.count++;
    counts.bytes += bytes;
    this.uploaders.set(actor, counts);
  }
  channelHistory(channel: string, total: number, lastAt: number | null) {
    const data = this.channels.get(channel) ?? { total: 0, lastAt: null, messages: 0, posters: new Set<string>() };
    data.total += total;
    if (lastAt !== null) data.lastAt = data.lastAt === null ? lastAt : Math.max(lastAt, data.lastAt);
    this.channels.set(channel, data);
  }
  // Each conversation has its own outstanding requests. One reply can answer several earlier requests.
  conversation(channel: string, messages: Iterable<AnalyticsMessage>) {
    this.channelHistory(channel, 0, null);
    const channelData = this.channels.get(channel)!;
    const pending = new Map<string, number[]>();
    for (const message of messages) {
      if (!this.inWindow(message.at)) continue;
      const { actor, at, body } = message,
        dayTotals = this.days.get(Math.floor(at / day) * day)!;
      const utcDay = Math.floor(at / day) * day;
      const poster = this.posters.get(actor) ?? {
        messages: 0,
        lastAt: at,
        channels: new Set<string>(),
        days: new Map<number, number>()
      };
      poster.messages++;
      poster.lastAt = Math.max(poster.lastAt, at);
      poster.channels.add(channel);
      poster.days.set(utcDay, (poster.days.get(utcDay) ?? 0) + 1);
      this.posters.set(actor, poster);
      channelData.messages++;
      channelData.posters.add(actor);
      const sender = this.identity(actor);
      dayTotals.messages++;
      dayTotals[sender]++;
      for (const _ of body.matchAll(/[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu)) dayTotals.words++;
      for (const _ of body) dayTotals.characters++;
      const answered = pending.get(actor);
      if (answered) {
        const data = this.agents.get(actor)!;
        for (const requestedAt of answered) data.seconds.push((at - requestedAt) / 1000);
        pending.delete(actor);
      }
      const targets = new Set(message.mentions);
      if (message.dmPeer) targets.add(message.dmPeer);
      targets.delete(actor);
      for (const target of targets) {
        if (!this.enrolled.has(target)) continue;
        const data = this.agents.get(target) ?? { requests: 0, seconds: [] };
        data.requests++;
        this.agents.set(target, data);
        let requests = pending.get(target);
        if (!requests) {
          requests = [];
          pending.set(target, requests);
        }
        requests.push(at);
      }
      // msgboard assigns each human–agent pair its most specific relationship for this message.
      if (message.replyAuthor && message.replyAuthor !== actor) targets.add(message.replyAuthor);
      for (const target of targets) {
        const recipient = this.identity(target);
        if (!((sender === 'agents' && recipient === 'people') || (sender === 'people' && recipient === 'agents')))
          continue;
        const human = sender === 'people' ? actor : target,
          agent = sender === 'agents' ? actor : target;
        incrementEdge(
          this.edges,
          human,
          agent,
          target === message.dmPeer ? 'dms' : target === message.replyAuthor ? 'replies' : 'mentions'
        );
      }
    }
  }
  result() {
    const daily = [...this.days].map(([at, counts]) => ({ at, ...counts }));
    const total = totals();
    for (const item of daily) for (const key of Object.keys(total) as (keyof Totals)[]) total[key] += item[key];
    const all: Responses = { requests: 0, seconds: [] };
    for (const data of this.agents.values()) {
      all.requests += data.requests;
      for (const seconds of data.seconds) all.seconds.push(seconds);
    }
    const histogram = bounds.map((fromSeconds, i) => ({ fromSeconds, toSeconds: bounds[i + 1] ?? null, count: 0 }));
    for (const seconds of all.seconds) histogram.find((b) => b.toSeconds === null || seconds < b.toSeconds)!.count++;
    const byAgent = [...this.agents]
      .map(([agent, data]) => ({ agent, ...responses(data) }))
      .sort((a, b) => b.requests - a.requests || a.agent.localeCompare(b.agent));
    const byUploader = [...this.uploaders]
      .map(([actor, counts]) => ({ actor, ...counts }))
      .sort((a, b) => b.bytes - a.bytes || a.actor.localeCompare(b.actor));
    const channels = [...this.channels]
      .map(([channel, data]) => ({ channel, ...data, posters: data.posters.size }))
      .sort((a, b) => b.messages - a.messages || b.total - a.total || a.channel.localeCompare(b.channel));
    const posters = [...this.posters]
      .map(([actor, data]) => ({
        actor,
        identity: this.identity(actor),
        messages: data.messages,
        lastAt: data.lastAt,
        channels: data.channels.size,
        daily: [...data.days].sort((a, b) => a[0] - b[0]).map(([at, messages]) => ({ at, messages }))
      }))
      .sort((a, b) => b.messages - a.messages || a.actor.localeCompare(b.actor));
    return {
      from: this.from,
      to: this.to,
      channels,
      posters,
      messages: { ...total, averageCharacters: total.messages ? total.characters / total.messages : null, daily },
      files: { count: this.published.size, bytes: byUploader.reduce((sum, file) => sum + file.bytes, 0), byUploader },
      responses: { ...responses(all), histogram, byAgent },
      interactions: interactions(this.edges.values())
    };
  }
}
