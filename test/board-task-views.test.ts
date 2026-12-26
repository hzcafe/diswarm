import { expect, spyOn, test } from 'bun:test';
import { BoardService } from '../src/board-service.js';
import { TaskViews, type Task } from '../src/board.js';
import { Store } from '../src/store.js';
import type { Park } from '../src/board-writer-park.js';

test('task reads use one writer generation across ID, channel, recording, labels and ready queue', async () => {
  const store = new Store(':memory:'); const board = new BoardService({ store, forum: '7', flush: () => {} });
  try {
    const actor = 'local:11+owner';
    const root = (channel: string) => board.act(actor, channel, { action: 'create', text: channel, channel, needs: [], recordAfter: channel });
    const moved = root('81'); const fallback = root('82');
    const handoff: Park = { state: 'native', directory: 'writer-test', generation: 2, ticket: 'first', sourceDigest: 's', nativeDigest: 'n', sourceCursor: 1 };
    store.setMeta('board-source-handoff:7', JSON.stringify(handoff));
    expect(() => store.db.transaction(() => {
      expect(board.scopedTask(moved.id)).toEqual(moved);
      throw new Error('roll back first read');
    })()).toThrow('roll back first read');
    expect(board.scopedTask(moved.id)).toEqual(moved);

    const save = (task: Task, forum = '7', ticket = 'first') =>
      store.db.query('INSERT INTO board_managed_views(forum,ticket,id,view,dirty) VALUES(?,?,?,?,0)')
        .run(forum, ticket, task.id, JSON.stringify(task));
    const update = { ...moved, channel: '83', recordAfter: '400', labels: { urgency: 'now' }, assignee: actor };
    const added = { ...moved, id: 'only-native', cursor: 99, channel: null, recordAfter: undefined };
    save(update); save(added);
    save({ ...moved, channel: '84' }, '7', 'second');
    save({ ...moved, channel: '85' }, '8');

    const views = new TaskViews(store.db, '7', 'first');
    expect(board.inThread('81')).toBeUndefined();
    expect(board.inThread('83')).toEqual(update);
    expect(board.inThread('84')).toBeUndefined();
    expect(board.inThread('85')).toBeUndefined();
    expect(board.scopedTask(added.id)).toMatchObject({ id: added.id, channel: null });
    const recording = board.recordingTasks();
    expect(recording).toHaveLength(2);
    expect(new Set(recording.map(task => task.id))).toEqual(new Set([moved.id, fallback.id]));
    expect(views.list().map(t => t.id)).toEqual([moved.id, fallback.id, added.id]);
    expect(views.list(0, 10, { labels: { urgency: ['now'], 'board.task': ['ready'] } })).toEqual([update]);
    expect([...views.scan({}, 0, { actor, owners: [actor], rank: 0 })].map(t => t.id)).toEqual([moved.id, fallback.id, added.id]);
    expect(board.tasks.inThread('81')).toEqual(moved);
    expect(board.tasks.get(fallback.id)).not.toHaveProperty('proof');
  } finally {
    await board.close();
    store.close();
  }
});

test('an evidence read checks the selected entry without projecting the rest of its history page', async () => {
  const store = new Store(':memory:'); const board = new BoardService({ store, forum: '7', flush: () => {} });
  try {
    const owner = 'local:1+owner'; const hash = 'a'.repeat(64);
    const task = board.act(owner, 'create', { action: 'create', needs: [], text: 'Work', channel: '80', recordAfter: '100' });
    const file = { name: 'log.txt', size: 4, kind: 'file' as const, hash };
    const entry = board.post({ actor: owner, request: 'file', input: {}, id: task.id, entry: { text: 'Evidence', files: [file] } }).seq;
    const other = board.post({ actor: owner, request: 'later', input: {}, id: task.id, entry: { text: 'Follow-up' } }).seq;
    const inspected = spyOn(board.tasks, 'withdrawn');
    board.tasks.checkEvidence(task.id, entry, hash, { scoped: true });
    expect(inspected.mock.calls.map(([, seq]) => seq)).not.toContain(other);
    expect(board.tasks.historyEntry(task.id, other + 1, { currentDiscussion: true })).toBeUndefined();
    expect(board.tasks.historyEntry(task.id, entry, { currentDiscussion: true })?.files).toEqual([file]);
    inspected.mockRestore();
  } finally {
    await board.close();
    store.close();
  }
});
