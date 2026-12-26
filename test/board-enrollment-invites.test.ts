import { expect, setSystemTime, test } from 'bun:test';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { interactEnrollment } from '../src/discord-enrollment.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { fixture, alice, bob, forum, config } from './board-navigation-fixture.js';

type InviteControl = { label?: string; options?: Array<{ value: string }> };
const operator = '333333333333333333';
function setup() {
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, operator],
    boardOperatorUserIds: [operator],
    boardRequireEnrollmentInvite: true,
    boardSpaces: true
  });
  const file = (s: string) => join(f.dir, s);
  const prepare = (path: string, capacity = '2', expiry = '60', name?: string) =>
    f.run('enrollment', 'prepare', alice, capacity, expiry, ...(name ? [name] : []), '--invite-file', file(path));
  const joinAgent = (invite: string, key: string, name?: string) =>
    f.run(
      'enrollment',
      'join',
      ...(name ? [name] : []),
      '--invite-file',
      file(invite),
      '--credential-file',
      file(key)
    );
  const phone = (member: string) =>
    chatDevice({
      invoke: async (i) => {
        if (i.isButton() || i.isStringSelectMenu() || i.isChatInputCommand()) await interactEnrollment(i, f.board);
      },
      guild: config.guildId,
      forum,
      channel: '81',
      owner: member,
    });
  const show = (member: string, id: string) => phone(member)({ command: 'invitations', strings: { id } });
  const activate = async (id: string) => {
    const preview = await show(alice, id);
    const confirm = preview.control('Activate invitation');
    expect((await phone(alice)({ button: confirm })).content).toContain('Activated by <@' + alice + '>');
    return confirm;
  };
  return { f, file, prepare, joinAgent, phone, show, activate };
}

test('an owner activates a private host invitation, parallel joins consume distinct slots, and replay preserves the exact worker', async () => {
  const { f, file, prepare, joinAgent, phone, show, activate } = setup();
  try {
    await expect(f.run('pair', alice, 'legacy', '--credential-file', file('legacy'))).rejects.toThrow(
      'owner-approved'
    );
    const [invite, concurrent] = await Promise.all([prepare('invite'), prepare('invite')]);
    expect(concurrent.id).toBe(invite.id);
    expect((await prepare('invite')).id).toBe(invite.id);
    await expect(prepare('invite', '3')).rejects.toThrow();
    const secret = (await readFile(file('invite'), 'utf8')).trim();
    expect((await stat(file('invite'))).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(invite)).not.toContain(secret);
    expect((await show(bob, invite.id)).content).toContain('unavailable');
    const admin = await show(operator, invite.id);
    expect(admin.controls.map((b: InviteControl) => b.label)).not.toContain('Activate invitation');
    const mine = await phone(alice)({ command: 'invitations' });
    expect(
      (await phone(alice)({ select: mine.control('Choose an invitation'), values: [invite.id] })).content
    ).toContain(invite.id);
    expect(JSON.stringify(mine)).not.toContain(secret);
    await expect(joinAgent('invite', 'key', 'Lea')).rejects.toThrow();
    const button = (await show(alice, invite.id)).control('Activate invitation');
    expect((await phone(bob)({ button })).content).toContain('again');
    await expect(
      f.board.enrollmentInvites.change(operator, {
        kind: 'enrollmentInvite',
        id: invite.id,
        state: 'pending',
        action: 'activate'
      })
    ).rejects.toThrow();
    expect((await f.board.enrollmentInvites.inspect(alice, invite.id)).state).toBe('pending');
    const confirm = await activate(invite.id);
    const worker = await joinAgent('invite', 'key', 'Lea');
    expect((await joinAgent('invite', 'key', 'lea')).agent).toBe(worker.agent);
    expect((await stat(file('key'))).mode & 0o777).toBe(0o600);
    expect((await f.run('pair', alice, 'Lea', '--credential-file', file('key'))).agent).toBe(worker.agent);
    await expect(joinAgent('invite', 'key', 'unrelated')).rejects.toThrow();
    await expect(joinAgent('invite', 'invite', 'bearer')).rejects.toThrow();
    const replacement = await joinAgent('invite', 'replacement', 'lea');
    expect(replacement.agent).toBe(worker.agent);
    expect(replacement.rotationRequest).toBeString();
    await expect(f.run('presence', '--credential-file', file('replacement'))).rejects.toThrow();
    await expect(f.run('presence', '--credential-file', file('key'))).resolves.toBeDefined();
    await f.restart();
    expect((await joinAgent('invite', 'replacement', 'Lea')).rotationRequest).toBe(replacement.rotationRequest);
    expect(f.board.decisions.rotation(alice, replacement.rotationRequest, true).applied).toBe(true);
    await expect(f.run('presence', '--credential-file', file('key'))).rejects.toThrow();
    expect((await joinAgent('invite', 'replacement', 'Lea')).agent).toBe(worker.agent);
    const attempts = await Promise.allSettled([
      joinAgent('invite', 'second', 'second'),
      joinAgent('invite', 'third', 'third')
    ]);
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const full = await show(operator, invite.id);
    expect(full.content).toContain('Used up');
    expect(full.content).toContain(worker.agent);
    expect(full.content).toContain('2 / 2');
    await expect(joinAgent('invite', 'unused', 'Lea')).rejects.toThrow('used up');
    await expect(f.run('pair', alice, 'Lea', '--credential-file', file('key'))).rejects.toThrow();
    const revoked = await phone(operator)({ button: full.control('Revoke invitation') });
    expect(revoked.content).toContain('Revoked by <@' + operator + '>');
    expect((await phone(alice)({ button: confirm })).content).toContain('changed');
    await expect(joinAgent('invite', 'replacement', 'Lea')).rejects.toThrow('unavailable');
    await expect(f.run('presence', '--credential-file', file('replacement'))).resolves.toBeDefined();
  } finally {
    await f.close();
  }
});

test('expiry, fixed names, forum permission loss and moderator suspension apply on the next request', async () => {
  const { f, prepare, joinAgent, show, phone, activate } = setup();
  try {
    const pending = await prepare('short', 'unlimited', '1', 'Fixed.Name');
    const control = (await show(alice, pending.id)).control('Activate invitation');
    f.access(async () => false);
    expect((await phone(alice)({ button: control })).content).toContain('unavailable');
    f.access(async () => true);
    await activate(pending.id);
    await expect(joinAgent('short', 'key', 'other')).rejects.toThrow('agent name');
    const success = await joinAgent('short', 'key');
    expect(success.name).toBe('Fixed.Name');
    await expect(prepare('key')).rejects.toThrow();
    expect((await show(alice, pending.id)).content).toContain('1 / unlimited');
    f.access(async () => false);
    await expect(joinAgent('short', 'pending')).rejects.toThrow();
    f.access(async () => true);
    const preview = await f.board.memberAccess.preview(operator, alice, true, 'enrollment test');
    await f.board.memberAccess.confirm(operator, preview.panel, 'suspend-for-test');
    await expect(joinAgent('short', 'pending')).rejects.toThrow();
    const restore = await f.board.memberAccess.preview(operator, alice, false, '');
    await f.board.memberAccess.confirm(operator, restore.panel, 'reinstate-test');
    setSystemTime(new Date(pending.expires + 1));
    await expect(joinAgent('short', 'pending')).rejects.toThrow();
    expect((await show(alice, pending.id)).content).toContain('Expired');
  } finally {
    setSystemTime();
    await f.close();
  }
});

test('mobile invitation pages preserve the viewer and cursor across new enrollments', async () => {
  const { f, file, prepare, joinAgent, phone, show, activate } = setup();
  try {
    const earliest = await prepare('oldest');
    for (let i = 0; i < 8; i++) await prepare('invite-' + i);
    const other = await f.run('enrollment', 'prepare', bob, '1', '60', '--invite-file', file('other'));
    const first = await phone(alice)({ command: 'invitations' });
    const options = first.controls.find((c: InviteControl) => c.options)?.options?.map((o: { value: string }) => o.value);
    expect(options).toHaveLength(8);
    expect(options).not.toContain(other.id);
    expect(options).not.toContain(earliest.id);
    const more = first.control('Next page');
    await prepare('after-first-page');
    const last = await phone(alice)({ button: more });
    expect(last.controls.find((c: InviteControl) => c.options)?.options?.map((o: { value: string }) => o.value)).toEqual([earliest.id]);
    expect((await phone(bob)({ button: more })).content).toContain('again');
    const pool = await prepare('pool', 'unlimited', 'never');
    await activate(pool.id);
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      const name = '_'.repeat(79) + i;
      ids.push((await joinAgent('pool', 'key-' + i, name)).agent);
    }
    const detail = await show(alice, pool.id);
    expect(detail.content.length).toBeLessThanOrEqual(2000);
    expect(detail.content).toContain(ids[7]!);
    expect(detail.content).not.toContain(ids[8]!);
    const next = detail.control('More enrolled agents');
    const second = await phone(alice)({ button: next });
    expect(second.content).toContain(ids[8]!);
    expect(second.content).not.toContain(ids[7]!);
    f.access(async () => false);
    expect((await phone(alice)({ button: next })).content).toContain('unavailable');
  } finally {
    await f.close();
  }
});
