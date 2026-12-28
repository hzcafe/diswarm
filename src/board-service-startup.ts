import type { boardCard } from './board-service-card.js';
import type { ServiceConfig } from './board-service-base.js';
import type { Task, TaskBoard } from './board.js';
import { InactiveBoardPost } from './chat.js';
import { swarmLaunchVersion } from './config.js';
import type { Store } from './store.js';

type Card = (task: Task) => ReturnType<typeof boardCard>;
export interface Startup { store: Store; tasks: TaskBoard; card: Card; config?: ServiceConfig | undefined }

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function restoreRecoveredCards({ store, tasks, card }: Startup) {
  const { forum } = tasks;
  const restoredCards = 'board-recovered-cards:' + forum;
  const staleCards = store.getMeta(restoredCards);
  if (!staleCards) return;
  const ids: unknown = JSON.parse(staleCards);
  store.db.transaction(() => {
    for (const id of isStringList(ids) ? ids : []) {
      const task = tasks.get(id);
      if (!task.channel) continue;
      const key = `board:${forum}:${id}:${task.channel}`;
      store.revise(key, card(task));
      // A managed edit can change Discord's copy while the archived source payload stays identical.
      store.db
        .query('UPDATE outbox SET pending=1,revision=revision+1,nextAttempt=0 WHERE key=? AND pending=0 AND message IS NOT NULL')
        .run(key);
    }
    store.db.query('DELETE FROM meta WHERE key=?').run(restoredCards);
  }).immediate();
}

function controlsLayout(config?: ServiceConfig) {
  const swarm = config?.swarm;
  return 'assign-hold-v1:' + (swarm ? `review-${config.artifacts?.enabled ?? true}-${swarmLaunchVersion(swarm)}` : '1');
}

function refreshCardControls({ store, tasks, card, config }: Startup) {
  const { forum } = tasks;
  const controls = `board-outcome-controls:${forum}`;
  const layout = controlsLayout(config);
  if (store.getMeta(controls) === layout) return;
  store.db.transaction(() => {
    const rows = store.db.query<{ view: string }, [string]>(`SELECT view FROM board_tasks WHERE forum=?
        AND json_extract(view,'$.channel') IS NOT NULL AND json_extract(view,'$.state') NOT IN ('completed','canceled')`);
    for (const { view } of rows.all(forum)) {
      const task: Task = JSON.parse(view);
      store.revise(`board:${forum}:${task.id}:${task.channel}`, card(task));
    }
    store.setMeta(controls, layout);
  }).immediate();
}

function retryInactivePosts({ store, tasks: { forum } }: Startup) {
  store.db
    .query(
      `UPDATE outbox SET blocked=0,nextAttempt=0,failure=NULL WHERE blocked=1
      AND failure=? AND json_extract(payload,'$.boardTask.forum')=?
      AND EXISTS (SELECT 1 FROM board_tasks WHERE forum=? AND id=json_extract(outbox.payload,'$.boardTask.id')
        AND json_extract(view,'$.channel')=outbox.channel)`
    )
    .run(InactiveBoardPost.code, forum, forum);
}

/** Brings task cards up to date with this build once the source writer is known to hold the records. */
export function refreshTaskCards(startup: Startup) {
  restoreRecoveredCards(startup);
  refreshCardControls(startup);
  retryInactivePosts(startup);
}

export function taskCardChanged(target: { store: Store; forum: string; card: Card }, task: Task, detachedPost?: string) {
  const { store, forum, card } = target;
  if (detachedPost) {
    store.db
      .query(`UPDATE outbox SET pending=0,blocked=0,failure=NULL WHERE channel=?
        AND json_extract(payload,'$.boardTask.forum')=? AND json_extract(payload,'$.boardTask.id')=?`)
      .run(detachedPost, forum, task.id);
  }
  if (!task.channel) return;
  const key = `board:${forum}:${task.id}:${task.channel}`;
  const delivery = card(task);
  store.enqueue(key, task.channel, delivery);
  store.revise(key, delivery);
}
