import type { Store } from './store.js';

export const guestActions = ['restrict', 'restore', 'invite-read', 'invite-write', 'withdraw'] as const;
export type GuestAction = (typeof guestActions)[number];
export type GuestPanel = {
  kind: 'guestAccess';
  name: string;
  space: string;
  target: string;
  action: GuestAction;
  path: string;
  revision: number;
};
export type GuestCan = Record<string, ('read' | 'post' | 'react' | 'label')[]>;
const unavailable = () => Error('This guest or channel is unavailable.');
export class BoardGuests {
  constructor(
    private store: Store,
    private forum: string
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_space_guests(space TEXT NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(space,actor));
      CREATE TABLE IF NOT EXISTS board_guest_channels(space TEXT NOT NULL,actor TEXT NOT NULL,path TEXT NOT NULL,writing INTEGER NOT NULL,PRIMARY KEY(space,actor,path));
      CREATE TABLE IF NOT EXISTS board_guest_changes(space TEXT NOT NULL,request TEXT NOT NULL,actor TEXT NOT NULL,target TEXT NOT NULL,action TEXT NOT NULL,path TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(space,request),UNIQUE(space,revision));`);
  }
  owner(actor: string) {
    if (/^discord:\d{15,20}$/.test(actor)) return actor.slice(8);
    if (!actor.startsWith('agent:')) return null;
    return (
      this.store.db
        .query<{ owner: string }, string[]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?')
        .get(this.forum, actor.slice(6))?.owner ?? null
    );
  }
  private marked(space: string, actor: string) {
    return !!this.store.db.query('SELECT 1 FROM board_space_guests WHERE space=? AND actor=?').get(space, actor);
  }
  isGuest(space: string, actor: string) {
    if (this.marked(space, actor)) return true;
    if (!actor.startsWith('agent:')) return false;
    const owner = this.owner(actor);
    return !!owner && this.marked(space, 'discord:' + owner);
  }
  private revision(space: string) {
    return (
      this.store.db
        .query<
          { revision: number },
          [string]
        >('SELECT max(revision) AS revision FROM board_guest_changes WHERE space=?')
        .get(space)?.revision ?? 0
    );
  }
  view(space: string, target: string) {
    const channels = this.store.db
      .query<
        { path: string; writing: number },
        string[]
      >('SELECT path,writing FROM board_guest_channels WHERE space=? AND actor=? ORDER BY path')
      .all(space, target);
    return {
      guest: this.isGuest(space, target),
      channels: channels.map((c) => ({ path: c.path, rights: c.writing ? 'write' : 'read' })),
      revision: this.revision(space)
    };
  }
  // One named Board serializes a policy change with its native requests and background deliveries.
  policy(space: string) {
    if (!this.store.db.query('SELECT 1 FROM board_space_guests WHERE space=? LIMIT 1').get(space))
      return undefined;
    // A mount can evaluate the caller, mentioned peers and schedule creators. Query only the identities it uses.
    const caps = new Map<string, GuestCan | null>();
    return (actor: string) => {
      if (caps.has(actor)) return caps.get(actor)!;
      let cap: GuestCan | null = null;
      if (this.isGuest(space, actor)) {
        const channels = this.store.db
          .query<
            { path: string; writing: number },
            string[]
          >('SELECT path,writing FROM board_guest_channels WHERE space=? AND actor=?')
          .all(space, actor);
        cap = Object.fromEntries(
          channels.map((c) => [c.path, c.writing ? ['read', 'post', 'react', 'label'] : ['read']])
        );
      }
      caps.set(actor, cap);
      return cap;
    };
  }
  validate(space: string, actor: string, target: string, action: GuestAction, path: string, manager: boolean) {
    const owner = this.owner(target);
    if (!owner || !guestActions.includes(action)) throw unavailable();
    const channelAction = action === 'invite-read' || action === 'invite-write' || action === 'withdraw';
    if (channelAction !== !!path) throw Error('Inviting or withdrawing a guest requires one exact channel.');
    const individual = this.marked(space, target);
    const inherited = target.startsWith('agent:') && this.marked(space, 'discord:' + owner);
    if (!manager) {
      if (actor !== 'discord:' + owner || !inherited || !channelAction) throw unavailable();
      const permission = this.store.db
        .query<
          { writing: number },
          string[]
        >('SELECT writing FROM board_guest_channels WHERE space=? AND actor=? AND path=?')
        .get(space, actor, path);
      if (!permission || (action === 'invite-write' && !permission.writing)) throw unavailable();
    }
    if (action === 'restrict' && (individual || inherited))
      throw Error('This identity is already a guest on this Board.');
    if (action === 'restore' && (!individual || inherited))
      throw Error('Restore the guest owner before restoring an agent individually.');
    if (channelAction && !individual && !inherited) throw Error('Designate this identity as a guest first.');
    if (inherited && action !== 'withdraw') {
      const cap = this.store.db
        .query<
          { writing: number },
          string[]
        >('SELECT writing FROM board_guest_channels WHERE space=? AND actor=? AND path=?')
        .get(space, 'discord:' + owner, path);
      if (!cap || (action === 'invite-write' && !cap.writing)) throw unavailable();
    }
    if (
      action === 'withdraw' &&
      !this.store.db
        .query('SELECT 1 FROM board_guest_channels WHERE space=? AND actor=? AND path=?')
        .get(space, target, path)
    )
      throw unavailable();
    return this.revision(space);
  }
  // The caller pairs a new agent and consumes its invitation in this same SQLite transaction.
  enroll(
    space: string,
    name: string,
    member: string,
    agent: string,
    channels: { path: string; writing: boolean; manager: boolean }[]
  ) {
    const target = 'agent:' + agent,
      actor = 'discord:' + member;
    if (!this.store.db.inTransaction || this.owner(target) !== member) throw unavailable();
    const apply = (action: GuestAction, path: string, manager: boolean) => {
      const revision = this.validate(space, actor, target, action, path, manager);
      this.apply(
        { kind: 'guestAccess', space, name, action, path, target, revision },
        actor,
        'enrollment/' + agent + '/' + action + '/' + path,
        manager
      );
    };
    if (!this.isGuest(space, target))
      apply(
        'restrict',
        '',
        channels.some((c) => c.manager)
      );
    for (const c of channels) apply(c.writing ? 'invite-write' : 'invite-read', c.path, c.manager);
  }
  apply(panel: GuestPanel, actor: string, request: string, manager: boolean) {
    const { space, target, action, path, revision } = panel;
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query<
            { actor: string; target: string; action: string; path: string; revision: number },
            string[]
          >('SELECT actor,target,action,path,revision FROM board_guest_changes WHERE space=? AND request=?')
          .get(space, request);
        if (prior) {
          if (
            prior.actor !== actor ||
            prior.target !== target ||
            prior.action !== action ||
            prior.path !== path ||
            prior.revision !== revision + 1
          )
            throw unavailable();
          return;
        }
        if (this.validate(space, actor, target, action, path, manager) !== revision)
          throw Error('Guest access changed. Open the control again.');
        const children = "SELECT 'agent:'||agent FROM board_agents WHERE forum=? AND owner=?";
        const human = target.startsWith('discord:'),
          owner = target.slice(8);
        if (action === 'restrict') {
          this.store.db.query('INSERT INTO board_space_guests VALUES(?,?)').run(space, target);
          if (human)
            this.store.db
              .query('DELETE FROM board_guest_channels WHERE space=? AND actor IN (' + children + ')')
              .run(space, this.forum, owner);
        } else if (action === 'restore') {
          if (human)
            this.store.db
              .query(
                "INSERT OR IGNORE INTO board_space_guests SELECT ?, 'agent:'||agent FROM board_agents WHERE forum=? AND owner=?"
              )
              .run(space, this.forum, owner);
          this.store.db.query('DELETE FROM board_space_guests WHERE space=? AND actor=?').run(space, target);
          this.store.db.query('DELETE FROM board_guest_channels WHERE space=? AND actor=?').run(space, target);
        } else if (action === 'withdraw') {
          this.store.db
            .query('DELETE FROM board_guest_channels WHERE space=? AND actor=? AND path=?')
            .run(space, target, path);
          if (human)
            this.store.db
              .query('DELETE FROM board_guest_channels WHERE space=? AND path=? AND actor IN (' + children + ')')
              .run(space, path, this.forum, owner);
        } else {
          const write = Number(action === 'invite-write');
          this.store.db
            .query(
              'INSERT INTO board_guest_channels VALUES(?,?,?,?) ON CONFLICT(space,actor,path) DO UPDATE SET writing=excluded.writing'
            )
            .run(space, target, path, write);
          if (human && !write)
            this.store.db
              .query(
                'UPDATE board_guest_channels SET writing=0 WHERE space=? AND path=? AND actor IN (' +
                  children +
                  ')'
              )
              .run(space, path, this.forum, owner);
        }
        this.store.db
          .query('INSERT INTO board_guest_changes VALUES(?,?,?,?,?,?,?)')
          .run(space, request, actor, target, action, path, revision + 1);
      })
      .immediate();
  }
}
