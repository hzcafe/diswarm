import assert from 'node:assert/strict';
import { join } from 'node:path';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactMemberAccess } from '../src/discord-member-access.js';
import { chatDevice } from './swarm-chat-fixture.js';
import type { Config } from '../src/config.js';

export async function verifyMemberAccess(
  board: BoardService,
  config: Config,
  channel: string,
  member: string,
  operator: string,
  agent: string,
  key: string
) {
  const phone = chatDevice(
    async (i) => {
      if (i.isChatInputCommand() || i.isButton()) await interactMemberAccess(i, board);
    },
    config.guildId,
    board.tasks.forum,
    channel,
    operator
  );
  const call = (key: string, ...args: string[]) =>
    boardCli(config.stateDir, [...args, '--credential-file', key]).then(JSON.parse);
  const preview = await phone({
    command: 'member-access',
    strings: { member, action: 'suspend', reason: 'Member access pilot' }
  });
  const confirm = preview.control('Suspend member');
  await call(key, 'presence');
  const pending = join(config.stateDir, 'member-pending.key');
  const rotation = await call(pending, 'prepare-rotation', agent);
  assert((await phone({ button: confirm })).content.includes('Suspended'));
  assert((await phone({ button: confirm })).content.includes('Suspended'));
  assert((await phone({ command: 'member-access' })).content.includes(member));
  await assert.rejects(call(key, 'presence'));
  assert.throws(() => board.decisions.rotation(member, rotation.request, true));
  await assert.rejects(call(join(config.stateDir, 'member-new.key'), 'pair', member, 'during-suspension'));
  const restore = await phone({ command: 'member-access', strings: { member, action: 'reinstate' } });
  assert((await phone({ button: restore.control('Reinstate member') })).content.includes('Active'));
  await call(key, 'presence');
  await assert.rejects(call(pending, 'pair', member, 'reuse-pending'));
  return {
    member,
    operator,
    agent,
    membersAreDistinct: member !== operator,
    pendingKeyRetired: true,
    originalKeyRestored: true,
    version: board.memberAccess.status(member).version
  };
}
