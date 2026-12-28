import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { fixture, alice, bob, forum } from './board-navigation-fixture.js';

type PanelButton = { label?: string; custom_id: string };
type Panel = { components: Array<{ toJSON(): { components: PanelButton[] } }> };
function control(panel: Panel, label: string): string {
  const buttons = panel.components.flatMap((r) => r.toJSON().components);
  const button = buttons.find((b) => b.label === label);
  if (!button) throw new Error('Missing ' + label + ' in ' + JSON.stringify(panel));
  return button.custom_id;
}
test('private controls keep mutes across participation, snapshot read state and audience, and recheck every click', async () => {
  const f = fixture();
  const mobile = (channel: string = forum, view = 'unread', token?: string, member = bob) =>
    f.mobile('', view, { token, member, channel, command: 'activity' });
  try {
    const visible = f.root('Review', '81');
      const hidden = f.root('Restricted', '82');
    const follow = await mobile('81');
    expect(follow.flags).toBe(MessageFlags.Ephemeral);
    expect(follow.content).toContain('0 unread');
    const first = await mobile('81', 'unread', control(follow, 'Follow post'));
    expect(first.content).toContain('Following');
    for (let i = 0; i < 7; i++)
      {f.post(visible.id, { text: 'Reply ' + i, source: { channel: '81', message: String(110 + i) } });}
    f.post(hidden.id, { text: '<@' + bob + '> private' });
    let deny = true;
    f.access(async (_member, channel) => !(deny && channel === '82'));
    const page = await mobile();
    expect(page.content).toContain('7 unread');
    expect(page.content).not.toContain('private');
    expect(page.content).toContain('/6/81/116');
    expect(page.content).not.toContain('Reply 1');
    const next = control(page, 'Next page');
      const readAll = control(page, 'Mark all read');
      const readPage = control(page, 'Mark page read');
    f.post(visible.id, { text: 'Late reply' });
    expect((await mobile(forum, 'unread', next)).content).toContain('Reply 1');
    expect((await mobile('81', 'unread', next)).content).toContain('unavailable');
    expect((await mobile(forum, 'unread', next, alice)).content).toContain('unavailable');
    await f.restart();
    expect((await mobile(forum, 'unread', readPage)).content).toContain('3 unread');
    deny = false;
    const marked = await mobile(forum, 'unread', readAll);
    expect(marked.content).toContain('2 unread');
    expect(marked.content).toContain('Late reply');
    expect(marked.content).toContain('private');
    const mute = control(await mobile('81'), 'Mute post');
    const muted = await mobile('81', 'unread', mute);
    expect(muted.content).toContain('Muted');
    expect((await mobile('81', 'unread', mute)).content).toContain('changed');
    f.post(visible.id, { text: 'Joining while muted' }, 'discord:' + bob);
    f.post(visible.id, { text: 'Quiet reply' });
    f.post(visible.id, { text: '<@!' + bob + '> direct while muted' });
    const mentions = await mobile('81', 'mentions');
    expect(mentions.content).toContain('direct while muted');
    expect(mentions.content).not.toContain('Quiet reply');
    const again = await mobile('81', 'unread', control(mentions, 'Follow post'));
    expect(again.content).toContain('Following');
    expect(again.content).not.toContain('Quiet reply');
    f.post(visible.id, { text: 'New reply' });
    expect((await mobile('81', 'replies')).content).toContain('New reply');
    f.access(async (_member, channel) => channel !== '81');
    expect((await mobile('81', 'unread', control(again, 'Refresh'))).content).toContain('readable');
    expect((await mobile()).content).not.toContain('New reply');
    for (const table of ['inputs', 'approvals', 'bindings'])
      {expect(f.store.db.query('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 });}
  } finally {
    await f.close();
  }
});

test('agent Activity checkpoints outlive panels and wake only on eligible work under current assignment', async () => {
  const f = fixture();
  try {
    const task = f.root('Work', '81');
      const other = f.root('Other', '82');
      const key = join(f.dir, 'a.key');
      const second = join(f.dir, 'b.key');
    const { agent } = await f.run('pair', alice, 'Reviewer', '--credential-file', key);
    const twin = await f.run('pair', alice, 'Reviewer', '--credential-file', second);
    const call = credentialCommands(f.run, key);
    const assign = (who: string | null) =>
      f.board.act(task.owner, crypto.randomUUID(), { action: 'assign', id: task.id, assignee: who });
    assign('agent:' + agent);
    let lookups = 0;
    f.access(async () => {
      lookups++;
      return true;
    });
    const start = await call('activity', task.id);
    const future = await call('activity-poll', task.id, '--cursor', start.checkpoint);
    expect(future.checkpoint).toBe(start.checkpoint);
    await expect(call('activity', 'all')).rejects.toThrow('one assigned task');
    await expect(
      call(
        'activity-poll',
        task.id,
        '--cursor',
        start.checkpoint.replace(/.$/, start.checkpoint.endsWith('X') ? 'Y' : 'X')
      )
    ).rejects.toThrow('unavailable');
    await call('activity-follow', task.id, 'follow');
    const subscribed = Promise.withResolvers<void>();
    f.access(async () => {
      lookups++;
      subscribed.resolve();
      return true;
    });
    const waiting = call('activity-wait', task.id, '--cursor', start.checkpoint, '--wait-seconds', '4');
    await subscribed.promise;
    const at = lookups;
    f.post(other.id, { text: 'Outside' });
    await Bun.sleep(10);
    expect(lookups).toBe(at);
    const id = f.post(task.id, { text: '@myagents review' });
    const delivery = await waiting;
    expect(delivery.items).toMatchObject([{ entry: id, reason: 'mention', seen: false }]);
    await call('activity-follow', task.id, 'mute');
    const hidden = '@[agent:' + agent + ']';
    f.post(task.id, { text: '`' + hidden + '` [' + hidden + '](https://example.test) \\' + hidden + ' @all' });
    f.post(task.id, { text: 'Address the other Reviewer @[agent:' + twin.agent + ']' });
    expect((await call('activity-poll', task.id, '--cursor', delivery.checkpoint)).items).toHaveLength(0);
    const direct = f.post(task.id, { text: 'Direct ' + hidden + ' and @myagents' });
    // Lose every short-lived UI panel. A worker can resume its durable signed checkpoint.
    f.store.db.query('DELETE FROM board_browser_controls').run();
    await f.restart();
    const resumed = await call('activity-poll', task.id, '--cursor', delivery.checkpoint);
    expect(resumed.items).toMatchObject([{ entry: direct, reason: 'mention', seen: false }]);
    const read = ['activity-read', task.id, 'page', '--cursor', resumed.panel, '--request-id', 'ack'];
    expect(await call(...read)).toEqual({ marked: 1 });
    expect(await call(...read)).toEqual({ marked: 1 });
    expect((await call('activity', task.id, 'all')).items[0].seen).toBe(true);
    assign('agent:' + twin.agent);
    await expect(call('activity', task.id)).rejects.toThrow('unavailable');
    await expect(
      f.run('activity-poll', task.id, '--cursor', resumed.checkpoint, '--credential-file', second)
    ).rejects.toThrow('unavailable');
    f.board.unlink('81');
    f.board.act(task.owner, 'rebind', { action: 'link', id: task.id, channel: '83', recordAfter: '250' });
    assign('agent:' + agent);
    await expect(call('activity-poll', task.id, '--cursor', resumed.checkpoint)).rejects.toThrow('unavailable');
    expect((await call('activity', task.id, 'all')).items).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('edits retract and add mentions; native and Board reaction copies give one notice until the last removal', async () => {
  const f = fixture();
  try {
    const task = f.root('Design', '81');
    const view = (member: string, filter: string) => f.mobile('here', filter, { member, channel: '81', command: 'activity' });
    const source = { channel: '81', message: '101' };
    const entry = f.post(task.id, { text: 'Initial text', source });
    const change = (on: boolean) =>
      f.board.transaction(
        () =>
          f.board.tasks.recordReaction(task.id, entry, { actor: 'gateway', change: { on, member: 'discord:' + bob, emoji: 'eyes', kind: 'normal', copy: '101' }, via: 'gateway' }
          ),
        false
      );
    expect((await view(bob, 'mentions')).content).toContain('0 unread');
    f.post(task.id, { text: 'Edited for <@' + bob + '>', source: { ...source, editedAt: 1 } });
    expect((await view(bob, 'mentions')).content).toContain('/6/81/101');
    f.post(task.id, { text: 'Recipient withdrawn', source: { ...source, editedAt: 2 } });
    expect((await view(bob, 'mentions')).content).toContain('0 unread');
    change(true);
    const react = (who: string, on: boolean) =>
      f.board.transaction(() =>
        f.board.tasks.react({ actor: 'discord:' + who, request: crypto.randomUUID() }, task.id, { entry, emoji: 'eyes', on, postScoped: true })
      );
    react(alice, true);
    react(bob, true);
    expect((await view(alice, 'reactions')).content).toContain('1 unread');
    expect((await view(bob, 'reactions')).content).toContain('0 unread');
    change(false);
    expect((await view(alice, 'reactions')).content).toContain('1 unread');
    react(bob, false);
    expect((await view(alice, 'reactions')).content).toContain('0 unread');
    change(true);
    f.board.removeMessage('81', '101');
    expect((await view(alice, 'reactions')).content).toContain('0 unread');
  } finally {
    await f.close();
  }
});

test('filtered worker checkpoints page forward, ignore unrelated commits and reject a divergent restore', async () => {
  const f = fixture();
  try {
    const root = f.root('Subscribed task', '81');
      const other = f.root('Unrelated', '82');
    const profile = '--profile';
      const worker = 'listener';
      const actor = 'local:' + process.getuid!() + '+' + worker;
    const run = (...args: string[]) => f.run(...args, profile, worker);
    await run('activity-follow', root.id, 'follow');
    const base = await run('activity', root.id, 'mentions');
    f.post(other.id, { text: 'Unrelated' });
    expect((await run('activity-poll', root.id, '--cursor', base.checkpoint)).checkpoint).toBe(base.checkpoint);
    f.post(root.id, { text: 'Ordinary followed reply' });
    const empty = await run('activity-poll', root.id, '--cursor', base.checkpoint);
    expect(empty.items).toHaveLength(0);
    expect(empty.panel).toBeNull();
    expect(empty.checkpoint).not.toBe(base.checkpoint);
    const mentions = [];
    for (let i = 0; i < 8; i++) {
      mentions.push(f.post(root.id, { text: '@[' + actor + '] mention ' + i }));
      f.post(root.id, { text: 'Ordinary reply ' + i });
    }
    const one = await run('activity-poll', root.id, '--cursor', empty.checkpoint);
    const two = await run('activity-poll', root.id, '--cursor', one.checkpoint);
    expect([...one.items, ...two.items].map((i) => i.entry)).toEqual(mentions);
    expect(one.more).toBe(true);
    expect(two.more).toBe(false);
    const again = await run('activity-poll', root.id, '--cursor', empty.checkpoint);
    expect(again.items).toEqual(one.items);
    const previous = f.board.tasks.lastSequence(root.id);
    f.store.db.query('UPDATE board_events SET at=at+1 WHERE seq=?').run(previous);
    await expect(run('activity-poll', root.id, '--cursor', two.checkpoint)).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});

test('quiet upgrade remembers previous participation and keeps historic replies out of new Activity', async () => {
  const f = fixture();
  try {
    const task = f.root('Existing task', '85');
    f.post(task.id, { text: 'Previous participation' }, 'discord:' + bob);
    f.post(task.id, { text: 'Historic mention <@' + bob + '>' });
    // Recreate the pre-Activity database while preserving its full task journal.
    for (const table of ['items', 'messages', 'subscriptions', 'seeds'])
      {f.store.db.exec('DROP TABLE board_activity_' + table);}
    f.store.db.query('DELETE FROM meta WHERE key=?').run('board-activity-start:' + forum);
    await f.restart();
    const panel = (view: string) => f.mobile('here', view, { member: bob, channel: '85', command: 'activity' });
    expect((await panel('all')).content).toContain('0 unread');
    f.post(task.id, { text: 'First reply after upgrade' });
    expect((await panel('replies')).content).toContain('First reply after upgrade');
    f.post(task.id, { text: 'Documentation https://example.test/?who=@humans and @humans.test' });
    expect((await panel('mentions')).content).toContain('No mentions');
    f.post(task.id, { text: 'Hello @humans.' });
    expect((await panel('mentions')).content).toContain('humans.');
    expect((await panel('all')).content).not.toContain('Historic mention');
    const controlBefore = control(await panel('all'), 'Mute post');
    f.board.unlink('85');
    f.board.act(task.owner, 'adopt-again', { action: 'link', id: task.id, channel: '85', recordAfter: '220' });
    const stale = await f.mobile('here', 'all', { token: controlBefore, member: bob, channel: '85', command: 'activity' });
    expect(stale.content).toContain('unavailable');
    expect((await panel('all')).content).toContain('0 unread');
  } finally {
    await f.close();
  }
});
