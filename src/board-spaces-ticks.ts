import type { ManagedWatcher } from './board-watchers.js';
import type { LocalTimerTask } from '@vercel/board/backend-local';
import type { SpaceCore, SpaceHooks } from './board-spaces-core.js';
import { mount, sealed } from './board-spaces-access.js';
import { runWatcher } from './board-spaces-watch-run.js';
import type { Space } from './board-spaces-types.js';

function watchTick(core: SpaceCore) {
  return async (w: ManagedWatcher) => {
    const space = core.store.db
      .query<Space, [string, string]>('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND id=?')
      .get(core.forum, w.space);
    if (!space?.ready) throw new Error('Watcher Board unavailable.');
    return core.serial(space.name, async () => {
      const current = core.watchers.get(w.gen);
      if (!current || current.state === 'stopped') return 300000;
      return mount(core, space, async (authority) => {
        await sealed(space, authority);
        return runWatcher({ core, space, authority }, current, true);
      });
    });
  };
}

function deliverTick(core: SpaceCore) {
  return async (id: string, task: LocalTimerTask | null) => {
    const space = core.store.db
      .query<
        Space,
        [string, string]
      >('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND id=? AND ready=1')
      .get(core.forum, id);
    if (!space) return;
    await core.serial(space.name, () =>
      mount(
        core,
        space,
        async (authority) => {
          await sealed(space, authority);
          if (task) await authority.deliverTask(task);
        },
        { recoverSchedules: task === null }
      )
    );
    core.board.spaceChanged(id);
  };
}

export const spaceHooks: SpaceHooks = { watch: watchTick, deliver: deliverTick };
