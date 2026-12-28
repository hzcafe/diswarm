import assert from 'node:assert/strict';
import { join } from 'node:path';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactAgentAccess } from '../src/discord-agent-access.js';
import { interactDecisions } from '../src/discord-decisions.js';
import { chatDevice } from './swarm-chat-fixture.js';
import type { Config } from '../src/config.js';

export async function verifyAgentAccess({ board, config, channel, owner, operator, agent, originalKey }: {
  board: BoardService;
  config: Config;
  channel: string;
  owner: string;
  operator: string;
  agent: string;
  originalKey: string;
}) {
  const phone = (member: string) =>
    chatDevice({
      invoke: async (input) => {
        if (input.isChatInputCommand() || input.isButton()) await interactAgentAccess(input, board);
      },
      guild: config.guildId,
      forum: board.tasks.forum,
      channel,
      owner: member,
    });
  const ownerPhone = phone(owner);
    const operatorPhone = phone(operator);
  const cli = (key: string, ...args: string[]) =>
    boardCli(config.stateDir, [...args, '--credential-file', key]).then(JSON.parse);
  const pendingKey = join(config.stateDir, 'pending-suspension.key');
    const replacement = join(config.stateDir, 'reinstated.key');
  const pending = await cli(pendingKey, 'prepare-rotation', agent);
  const pendingView = await operatorPhone({
    command: 'agent-access',
    agent,
    strings: { action: 'suspend', reason: 'Pilot access check' }
  });
  const confirm = pendingView.control('Suspend agent');
  assert((await operatorPhone({ button: confirm })).content.includes('Suspended'));
  assert((await operatorPhone({ button: confirm })).content.includes('Suspended'));
  await assert.rejects(cli(originalKey, 'presence'), /credential|unavailable/i);
  assert.throws(() => board.decisions.rotation(owner, pending.request, true));
  await assert.rejects(cli(pendingKey, 'pair', owner, 'new-key'), /credential/);
  const reinstate = await operatorPhone({ command: 'agent-access', agent, strings: { action: 'reinstate' } });
  assert((await operatorPhone({ button: reinstate.control('Lift suspension') })).content.includes('Active'));
  await cli(originalKey, 'presence');
  const revoke = await ownerPhone({ command: 'agent-access', agent, strings: { action: 'revoke-key' } });
  assert((await ownerPhone({ button: revoke.control('Revoke current key') })).content.includes('Key revoked'));
  await assert.rejects(cli(originalKey, 'presence'), /credential|unavailable/i);
  const prepared = await cli(replacement, 'prepare-rotation', agent);
  const rotate = chatDevice({
    invoke: (i) => interactDecisions(i, board.decisions, board.tasks.forum),
    guild: config.guildId,
    forum: board.tasks.forum,
    channel,
    owner,
  });
  const preview = await rotate({ command: 'rotate', strings: { request: prepared.request } });
  assert((await rotate({ button: preview.control('Replace credential') })).content.includes(agent));
  await cli(replacement, 'presence');
  await assert.rejects(cli(originalKey, 'pair', owner, 'original-key'), /credential/);
  return {
    agent,
    owner,
    operator,
    pendingReplacementRetired: true,
    suspensionReplayed: true,
    retiredKeyDenied: true,
    activeKeyRestored: true
  };
}
