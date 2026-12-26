import { isDeepStrictEqual } from 'node:util';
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
export type GuestCan = Record<string, Array<'read' | 'post' | 'react' | 'label'>>;
export interface GuestRequest { space: string; actor: string; target: string; action: GuestAction; path: string; manager: boolean }
const isChannelAction = (action: GuestAction) => action === 'invite-read' || action === 'invite-write' || action === 'withdraw';
const isOwnerInvite = (actor: string, owner: string, inherited: boolean, channelAction: boolean) =>
  actor === 'discord:' + owner && inherited && channelAction;
function standingProblem(action: GuestAction, individual: boolean, inherited: boolean) {
  const guest = individual || inherited;
  if (action === 'restrict' && guest) return 'This identity is already a guest on this Board.';
  if (action === 'restore' && (!individual || inherited)) return 'Restore the guest owner before restoring an agent individually.';
  if (isChannelAction(action) && !guest) return 'Designate this identity as a guest first.';
  return undefined;
}
const unavailable = () => new Error('This guest or channel is unavailable.');
export class BoardGuests {
  constructor(
    private readonly store: Store,
    private readonly forum: string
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
  private channels(space: string, actor: string) {
    return this.store.db.query<{ path: string; writing: number }, [string, string]>(
      'SELECT path,writing FROM board_guest_channels WHERE space=? AND actor=? ORDER BY path'
    ).all(space, actor);
  }
  view(space: string, target: string) {
    return {
      guest: this.isGuest(space, target),
      channels: this.channels(space, target).map(c => ({ path: c.path, rights: c.writing ? 'write' : 'read' })),
      revision: this.revision(space)
    };
  }
  // One named Board serializes a policy change with its native requests and background deliveries.
  policy(space: string) {
    if (!this.store.db.query('SELECT 1 FROM board_space_guests WHERE space=? LIMIT 1').get(space))
      {return undefined;}
    // A mount can evaluate the caller, mentioned peers and schedule creators. Query only the identities it uses.
    const caps = new Map<string, GuestCan | null>();
    return (actor: string) => {
      const known = caps.get(actor);
      if (known !== undefined) return known;
      let cap: GuestCan | null = null;
      if (this.isGuest(space, actor)) {
        cap = Object.fromEntries(
          this.channels(space, actor).map(c => [c.path, c.writing ? ['read', 'post', 'react', 'label'] : ['read']])
        );
      }
      caps.set(actor, cap);
      return cap;
    };
  }
  private channelRight(space: string, actor: string, path: string) {
    return this.store.db
      .query<{ writing: number }, string[]>('SELECT writing FROM board_guest_channels WHERE space=? AND actor=? AND path=?')
      .get(space, actor, path);
  }
  private checkStanding({ action, manager, actor }: GuestRequest, owner: string, standing: { individual: boolean; inherited: boolean }) {
    const { individual, inherited } = standing;
    const channelAction = isChannelAction(action);
    if (!manager && !isOwnerInvite(actor, owner, inherited, channelAction)) throw unavailable();
    const problem = standingProblem(action, individual, inherited);
    if (problem) throw new Error(problem);
  }
  private checkChannels({ space, target, action, path, manager }: GuestRequest, owner: string, inherited: boolean) {
    if (inherited && (!manager || action !== 'withdraw')) {
      const cap = this.channelRight(space, 'discord:' + owner, path);
      if (!cap || (action === 'invite-write' && !cap.writing)) throw unavailable();
    }
    if (action === 'withdraw' && !this.channelRight(space, target, path)) throw unavailable();
  }
  validate(request: GuestRequest) {
    const { space, target, action, path } = request;
    const owner = this.owner(target);
    if (!owner || !guestActions.includes(action)) throw unavailable();
    if (isChannelAction(action) !== !!path) throw new Error('Inviting or withdrawing a guest requires one exact channel.');
    const individual = this.marked(space, target);
    const inherited = target.startsWith('agent:') && this.marked(space, 'discord:' + owner);
    this.checkStanding(request, owner, { individual, inherited });
    this.checkChannels(request, owner, inherited);
    return this.revision(space);
  }
  // The caller pairs a new agent and consumes its invitation in this same SQLite transaction.
  enroll(
    { space, name, channels }: { space: string; name: string; channels: Array<{ path: string; writing: boolean; manager: boolean }> },
    member: string,
    agent: string
  ) {
    const target = 'agent:' + agent;
    const actor = 'discord:' + member;
    if (!this.store.db.inTransaction || this.owner(target) !== member) throw unavailable();
    const apply = (action: GuestAction, path: string, manager: boolean) => {
      const revision = this.validate({ space, actor, target, action, path, manager });
      this.apply(
        { kind: 'guestAccess', space, name, action, path, target, revision },
        actor,
        'enrollment/' + agent + '/' + action + '/' + path,
        manager
      );
    };
    if (!this.isGuest(space, target))
      {apply(
        'restrict',
        '',
        channels.some((c) => c.manager)
      );}
    for (const c of channels) apply(c.writing ? 'invite-write' : 'invite-read', c.path, c.manager);
  }
  private change(space: string, target: string, action: GuestAction, path: string) {
    const children = "SELECT 'agent:'||agent FROM board_agents WHERE forum=? AND owner=?";
    const human = target.startsWith('discord:');
    const owner = target.slice(8);
    const db = this.store.db;
    const changes: Record<GuestAction, () => void> = {
      restrict: () => {
        db.query('INSERT INTO board_space_guests VALUES(?,?)').run(space, target);
        if (human)
          {db.query('DELETE FROM board_guest_channels WHERE space=? AND actor IN (' + children + ')').run(space, this.forum, owner);}
      },
      restore: () => {
        if (human)
          {db
            .query(
              "INSERT OR IGNORE INTO board_space_guests SELECT ?, 'agent:'||agent FROM board_agents WHERE forum=? AND owner=?"
            )
            .run(space, this.forum, owner);}
        db.query('DELETE FROM board_space_guests WHERE space=? AND actor=?').run(space, target);
        db.query('DELETE FROM board_guest_channels WHERE space=? AND actor=?').run(space, target);
      },
      withdraw: () => {
        db.query('DELETE FROM board_guest_channels WHERE space=? AND actor=? AND path=?').run(space, target, path);
        if (human)
          {db
            .query('DELETE FROM board_guest_channels WHERE space=? AND path=? AND actor IN (' + children + ')')
            .run(space, path, this.forum, owner);}
      },
      'invite-read': () => this.invite(space, target, path, false),
      'invite-write': () => this.invite(space, target, path, true)
    };
    changes[action]();
  }
  private invite(space: string, target: string, path: string, writing: boolean) {
    const write = Number(writing);
    this.store.db
      .query(
        'INSERT INTO board_guest_channels VALUES(?,?,?,?) ON CONFLICT(space,actor,path) DO UPDATE SET writing=excluded.writing'
      )
      .run(space, target, path, write);
    if (target.startsWith('discord:') && !write)
      {this.store.db
        .query(
          "UPDATE board_guest_channels SET writing=0 WHERE space=? AND path=? AND actor IN (SELECT 'agent:'||agent FROM board_agents WHERE forum=? AND owner=?)"
        )
        .run(space, path, this.forum, target.slice(8));}
  }
  apply(panel: GuestPanel, actor: string, request: string, manager: boolean) {
    const { space, target, action, path, revision } = panel;
    return this.store.db
      .transaction(() => {
        const change = { actor, target, action, path, revision: revision + 1 };
        const prior = this.store.db.query<typeof change, [string, string]>(
          'SELECT actor,target,action,path,revision FROM board_guest_changes WHERE space=? AND request=?'
        ).get(space, request);
        if (prior) {
          if (!isDeepStrictEqual(prior, change)) throw unavailable();
          return;
        }
        if (this.validate({ space, actor, target, action, path, manager }) !== revision)
          {throw new Error('Guest access changed. Open the control again.');}
        this.change(space, target, action, path);
        this.store.db
          .query('INSERT INTO board_guest_changes VALUES(?,?,?,?,?,?,?)')
          .run(space, request, actor, target, action, path, revision + 1);
      })
      .immediate();
  }
}
