import { hasTable } from './sqlite-columns.js';
import { hasNativeWorkers } from './board-supervised-claims.js';
import { assignmentIdentity, nativeActor, type Source } from './board-task-stage.js';
import { canonicalBoardActor } from './board-authority.js';
import type { Store } from './store.js';
import { incompatible } from './board-task-recovery-common.js';

function knownActors(source: Source, store: Store) {
  const known = new Set(
    store.db
      .query<{ actor: string }, [string]>('SELECT DISTINCT actor FROM board_events WHERE forum=?')
      .all(source.forum)
      .map((r) => r.actor)
  );
  for (const [agent, owner] of source.agents) {
    known.add(agent);
    known.add(owner);
  }
  for (const task of source.tasks.values()) {
    if (task.assignee) known.add(task.assignee);
    if (task.holder) known.add(task.holder);
  }
  return known;
}

function endedWorkers(store: Store, forum: string, ticket: string) {
  if (!hasNativeWorkers(store.db)) return [];
  return store.db.query<{id:string},[string,string]>("SELECT id FROM board_workers WHERE forum=? AND ticket=? AND stage='ended' AND json_extract(spec,'$.id')=id")
    .all(forum, ticket).map(({ id }) => 'swarm:' + id);
}

function managedAssignments(store: Store, forum: string, ticket: string) {
  if (!hasTable(store.db, 'board_managed_requests')) return [];
  return store.db.query<{owner:string;assignee:string},[string,string]>(
    "SELECT actor AS owner,json_extract(response,'$.assignee') AS assignee FROM board_managed_requests WHERE forum=? AND ticket=? AND event IS NOT NULL AND json_extract(command,'$.action') IN ('create','assign') AND json_extract(response,'$.assignee') IS NOT NULL"
  ).all(forum, ticket);
}

const directActor = /^(?:discord:\d{1,20}|local:\d{1,20}\+[\w.-]{1,80})$/;

export function actorDecoder(source: Source, store: Store, ticket?: string) {
  const known = knownActors(source, store);
  const profiles = new Map<string, string>();
  const registerProfile = (actor: string, owner: string) => {
    const who = assignmentIdentity(actor, owner, source.agents.get(actor));
    if (who.profile) profiles.set(nativeActor(who), actor);
  };
  const owners = new Set(Array.from(source.tasks.values(), (t) => t.owner));
  for (const actor of known) {
    const owner = source.agents.get(actor);
    const candidates = owner ? [owner] : actor.startsWith('local:') ? owners : [];
    for (const taskOwner of candidates) registerProfile(actor, taskOwner);
  }
  if (ticket) {
    for (const worker of endedWorkers(store, source.forum, ticket)) known.add(worker);
    for (const { owner, assignee } of managedAssignments(store, source.forum, ticket)) registerProfile(assignee, owner);
  }
  return (id: string) => {
    const profile = profiles.get(id);
    if (profile !== undefined) return profile;
    const actor = canonicalBoardActor(id);
    if (actor !== undefined && (known.has(actor) || directActor.test(actor))) return actor;
    throw incompatible('an actor has no verified Diswarm identity mapping');
  };
}
