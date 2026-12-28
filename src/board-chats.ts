import { cursorPage } from './pagination.js';
import { chatArguments } from './board-request.js';
import { addColumns } from './sqlite-columns.js';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';
import { chatPage, chatPreferences, insertChat, pageSize, unreadChats, type PageOrder, type Pair } from './board-chat-records.js';

export { chatCommands } from './board-request.js';
export const maxChatLength = 1800;
const unavailable = () => new Error('This agent conversation is unavailable.');
export type { ChatEntry } from './board-chat-records.js';
export interface ChatPanel {
  kind: 'chat';
  agent: string;
  name: string;
  generation: number;
  draftVersion: number;
  older: number | null;
  shown: number[];
}
type ChatActor = { member: string; credential?: never } | { credential: string; member?: never };
interface Grant { mode: 'read' | 'write'; generation?: number }
export interface ChatToggle { expected: number; enabled: boolean; request: string }
export interface ChatDraft { generation: number; expected: number; body?: string }
export interface ChatMessage { generation?: number; request: string; body: string; draftVersion?: number }
const pairQuery = `SELECT a.owner,a.agent,a.name,COALESCE(c.generation,0) AS generation,COALESCE(c.enabled,0) AS enabled
  FROM board_agents a LEFT JOIN board_chats c ON c.forum=a.forum AND c.agent=a.agent AND c.owner=a.owner`;
function position(value: string) {
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)))
    {throw new Error('Use a valid chat message position.');}
  return Number(value);
}

export class BoardChats {
  private readonly forum: string;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly notify: (agent: string) => void
  ) {
    this.forum = board.tasks.forum;
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_chats(
      forum TEXT NOT NULL,owner TEXT NOT NULL,agent TEXT NOT NULL,generation INTEGER NOT NULL,enabled INTEGER NOT NULL,
      PRIMARY KEY(forum,owner,agent));
    CREATE TABLE IF NOT EXISTS board_chat_preferences(
      forum TEXT NOT NULL,owner TEXT NOT NULL,agent TEXT NOT NULL,before INTEGER,draft TEXT NOT NULL DEFAULT '',
      draftVersion INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,owner,agent));
    CREATE TABLE IF NOT EXISTS board_chat_messages(
      id INTEGER PRIMARY KEY,forum TEXT NOT NULL,owner TEXT NOT NULL,agent TEXT NOT NULL,position INTEGER NOT NULL,
      author TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,seen INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL,replyTo INTEGER,
      UNIQUE(forum,owner,agent,position),UNIQUE(forum,author,request));
    CREATE INDEX IF NOT EXISTS board_chat_unread ON board_chat_messages(forum,owner,agent,author) WHERE seen=0;`);
    addColumns(store.db, 'board_chat_messages', { replyTo: 'INTEGER' });
  }
  private pair(agent: string) {
    const p = this.store.db
      .query<Pair, [string, string]>(pairQuery + ' WHERE a.forum=? AND a.agent=?')
      .get(this.forum, agent);
    if (!p) throw unavailable();
    return p;
  }
  private async access<T>(reader: ChatActor, agent: string, { mode, generation }: Grant, work: (pair: Pair, actor: string) => T) {
    const checked = () => {
      const pair = this.pair(agent);
      if (reader.credential !== undefined) {
        if (this.board.decisions.agentIdentity(reader.credential) !== agent || !pair.enabled) throw unavailable();
      } else if (!reader.member || reader.member !== pair.owner) throw unavailable();
      if (generation !== undefined && generation !== pair.generation) throw unavailable();
      return pair;
    };
    const before = checked();
    if (!(await this.board.postAccess(before.owner, this.forum, mode))) throw unavailable();
    this.board.checkOpen();
    return this.store.db
      .transaction(() => {
        const pair = checked();
        if (pair.owner !== before.owner || pair.generation !== before.generation) throw unavailable();
        return work(pair, reader.member ? 'discord:' + reader.member : 'agent:' + agent);
      })
      .immediate();
  }
  async list(owner: string, after: number, unreadOnly = false) {
    if (!Number.isSafeInteger(after) || after < 0 || !(await this.board.postAccess(owner, this.forum, 'read')))
      {throw unavailable();}
    this.board.checkOpen();
    const rows = this.store.db
      .query<Pair & { cursor: number; unread: number }, [string, string, number, number]>(
        `WITH pairs AS (
      SELECT a.rowid AS cursor,a.agent,a.owner,a.name,COALESCE(c.enabled,0) AS enabled,COALESCE(c.generation,0) AS generation,
        (SELECT count(*) FROM board_chat_messages m WHERE m.forum=a.forum AND m.owner=a.owner AND m.agent=a.agent AND m.seen=0 AND m.author!='discord:'||a.owner) AS unread
      FROM board_agents a LEFT JOIN board_chats c ON c.forum=a.forum AND c.owner=a.owner AND c.agent=a.agent
      WHERE a.forum=? AND a.owner=? AND a.rowid>?) SELECT * FROM pairs WHERE (?=0 OR unread>0) ORDER BY cursor LIMIT 21`
      )
      .all(this.forum, owner, after, Number(unreadOnly));
    return cursorPage(rows, 20, pair => pair.cursor);
  }
  toggle(owner: string, agent: string, { expected, enabled, request }: ChatToggle) {
    return this.access({ member: owner }, agent, { mode: 'write' }, (pair) => {
      const input = { action: 'chat-access', agent, expected, enabled };
      // The generic mutation receipt contains only the generation. Private bodies stay in the chat table.
      return this.board.tasks.write({ actor: 'discord:' + owner, request, input }, () => {
        if (pair.generation !== expected) throw unavailable();
        const generation = pair.generation + 1;
        this.store.db
          .query(
            `INSERT INTO board_chats VALUES(?,?,?,?,?)
          ON CONFLICT(forum,owner,agent) DO UPDATE SET generation=excluded.generation,enabled=excluded.enabled`
          )
          .run(this.forum, owner, agent, generation, Number(enabled));
        return { generation };
      });
    }).then((result) => {
      this.notify(agent);
      return result;
    });
  }
  private page(pair: Pair, actor: string, order: PageOrder, cursor: number) {
    const page = chatPage(this.store.db, this.forum, { pair, actor, order, cursor });
    return { ...pair, items: page.items, unread: unreadChats(this.store.db, this.forum, pair, actor), more: page.more, next: page.next };
  }
  attention(owner: string, agent?: string, through = Number.MAX_SAFE_INTEGER) {
    const row = this.store.db
      .query<{ unread: number; head: number }, Array<string | number>>(
        `SELECT COUNT(*) AS unread,COALESCE(MAX(id),0) AS head
      FROM board_chat_messages WHERE forum=? AND owner=? AND seen=0 AND author!=? AND id<=?${agent ? ' AND agent=?' : ''}`
      )
      .get(this.forum, owner, 'discord:' + owner, through, ...(agent ? [agent] : []));
    return row ?? { unread: 0, head: 0 };
  }
  markAll(owner: string, head: number) {
    return this.store.db
      .query('UPDATE board_chat_messages SET seen=1 WHERE forum=? AND owner=? AND author!=? AND seen=0 AND id<=?')
      .run(this.forum, owner, 'discord:' + owner, head).changes;
  }
  private preferences(pair: Pair) {
    return chatPreferences(this.store.db, this.forum, pair);
  }
  memberPage(owner: string, agent: string, before?: number, generation?: number) {
    return this.access({ member: owner }, agent, { mode: 'read', generation }, (p, actor) => {
      if (before !== undefined)
        {this.store.db
          .query(
            `INSERT INTO board_chat_preferences(forum,owner,agent,before) VALUES(?,?,?,?)
        ON CONFLICT(forum,owner,agent) DO UPDATE SET before=excluded.before`
          )
          .run(this.forum, owner, agent, before === Number.MAX_SAFE_INTEGER ? null : before);}
      const prefs = this.preferences(p);
      return {
        ...this.page(p, actor, 'older', prefs.before ?? Number.MAX_SAFE_INTEGER),
        before: prefs.before,
        draftVersion: prefs.draftVersion,
        hasDraft: prefs.draft.length > 0
      };
    });
  }
  draft(owner: string, agent: string, { generation, expected, body }: ChatDraft) {
    return this.access({ member: owner }, agent, { mode: 'read', generation }, (p) => {
      const prefs = this.preferences(p);
      if (body !== undefined && body === prefs.draft) return { body, version: prefs.draftVersion };
      if (prefs.draftVersion !== expected)
        {throw new Error('The draft changed on another device. Reopen the conversation.');}
      if (body === undefined) return { body: prefs.draft, version: prefs.draftVersion };
      if (body.length > maxChatLength) throw new Error('Drafts can contain up to 1800 characters.');
      this.store.db
        .query(
          `INSERT INTO board_chat_preferences(forum,owner,agent,draft,draftVersion) VALUES(?,?,?,?,?)
        ON CONFLICT(forum,owner,agent) DO UPDATE SET draft=excluded.draft,draftVersion=excluded.draftVersion`
        )
        .run(this.forum, owner, agent, body, expected + 1);
      return { body, version: expected + 1 };
    });
  }
  source(owner: string, agent: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    return (
      this.store.db
        .query<
          { seq: number; message: string; text: string },
          [string, string, string, number]
        >('SELECT position AS seq,CAST(position AS TEXT) AS message,body AS text FROM board_chat_messages WHERE forum=? AND owner=? AND agent=? AND position=?')
        .get(this.forum, owner, agent, seq) ?? undefined
    );
  }
  hasConsent(owner: string, agent: string, generation: number) {
    const p = this.pair(agent);
    return Boolean(p.enabled && p.owner === owner && p.generation === generation);
  }
  async decisionAccess(owner: string, agent: string, mode: 'read' | 'write', anchor?: string) {
    const pair = this.pair(agent);
    if (pair.owner !== owner || !pair.enabled || !(await this.board.postAccess(owner, this.forum, mode))) return false;
    this.board.checkOpen();
    const current = this.pair(agent);
    return current.owner === owner &&
      current.enabled &&
      pair.generation === current.generation &&
      (!anchor || this.source(owner, agent, Number(anchor)))
      ? { name: 'Chat with ' + current.name }
      : false;
  }
  async answer<T>(
    owner: string,
    agent: string,
    generation: number,
    work: (post: (request: string, text: string, replyTo: number | null) => number) => T
  ) {
    const result = await this.access({ member: owner }, agent, { mode: 'write', generation }, (p, actor) => {
      if (!p.enabled) throw unavailable();
      return work((request, text, replyTo) => insertChat(this.store.db, this.forum, p, { actor, request, body: text, replyTo }).position);
    });
    this.notify(agent);
    return result;
  }
  send(reader: ChatActor, agent: string, { generation, request, body, draftVersion }: ChatMessage) {
    if (!body.trim() || body.length > maxChatLength || !request || request.length > 200)
      {throw new Error('Supply a message of 1–1800 characters and a request ID of up to 200 characters.');}
    return this.access(reader, agent, { mode: 'write', generation }, (p, actor) => {
      if (!p.enabled) throw unavailable();
      const result = insertChat(this.store.db, this.forum, p, { actor, request, body, replyTo: null });
      // A successful send clears only the draft that this device started with.
      if (reader.member && draftVersion !== undefined)
        {this.store.db
          .query(
            `UPDATE board_chat_preferences SET draft='',draftVersion=draftVersion+1
        WHERE forum=? AND owner=? AND agent=? AND draftVersion=? AND draft!=''`
          )
          .run(this.forum, p.owner, agent, draftVersion);}
      return result;
    }).then((result) => {
      this.notify(agent);
      return result;
    });
  }
  mark(reader: ChatActor, agent: string, generation: number | undefined, positions: number[]) {
    if (!positions.length || positions.length > pageSize || positions.some((n) => !Number.isSafeInteger(n) || n <= 0))
      {throw new Error('Choose up to three displayed chat positions.');}
    return this.access(reader, agent, { mode: 'read', generation }, (p, actor) => ({
      marked: this.store.db
        .query(
          `UPDATE board_chat_messages SET seen=1
      WHERE forum=? AND owner=? AND agent=? AND author!=? AND seen=0 AND position IN (SELECT value FROM json_each(?))`
        )
        .run(this.forum, p.owner, agent, actor, JSON.stringify(positions)).changes
    }));
  }
  async command(token: string, args: string[], request: string, signal: AbortSignal) {
    const agent = this.board.decisions.agentIdentity(token); const reader = { credential: token };
    const command = chatArguments(args);
    if (!command) throw new Error('Use chat-read [AFTER], chat-send MESSAGE, chat-seen POSITION…, or chat-wait AFTER.');
    if (command[0] === 'chat-send') return this.send(reader, agent, { request, body: command[1] });
    if (command[0] === 'chat-seen') {
      const [, ...positions] = command;
      return this.mark(reader, agent, undefined, positions.map(position));
    }
    const [action, cursor] = command; const after = position(cursor ?? '0');
    const generation = this.pair(agent).generation; const ticket = this.board.presence.begin();
    const read = () =>
      this.access(reader, agent, { mode: 'read', generation }, (p, actor) => {
        signal.throwIfAborted();
        const result = this.page(p, actor, action === 'chat-wait' ? 'incoming' : 'after', after);
        const matching = action === 'chat-wait' ? result.items.length > 0 : Boolean(this.store.db.query(
          'SELECT 1 FROM board_chat_messages WHERE forum=? AND owner=? AND agent=? AND position>? AND author!=? LIMIT 1'
        ).get(this.forum, p.owner, agent, after, actor));
        this.board.presence.observe(agent, ticket, { scope: { kind: 'chat', generation }, cursor: cursor === undefined ? null : after,
          matching, holding: action === 'chat-wait' && !matching });
        return action === 'chat-read' || result.items.length ? result : undefined;
      });
    if (action === 'chat-read') return read();
    try {
      return await this.board.watch(['chat:' + agent, 'credential:agent:' + agent], signal, read);
    } finally {
      this.board.presence.endWait(agent, ticket);
    }
  }
}
