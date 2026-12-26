import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openBoardConnection } from '../src/board-connect.js';
import { boardPrincipal } from '../src/board-authority.js';
import type { BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumSchedule({ board, config, channel, owner, agent, name, task, sha }: {
  board: BoardService;
  config: Config;
  channel: string;
  owner: string;
  agent: string;
  name: string;
  task: string;
  sha: string;
}) {
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel,
    owner,
  });
  const lane = 'automation/reminders';
    const marker = 'Private scheduled review ' + task + ' ' + sha;
  const home = await phone({ command: 'space', strings: { board: name } });
  const form = await phone({ button: home.control('Create channel') });
  const target = await phone({ submit: form.modal!.custom_id, fields: { path: lane, audience: 'private' } });
  const grant = await board.spaces!.grant({
    reader: { member: owner },
    name,
    pattern: lane,
    target: 'agent:' + agent,
    rights: 'reader',
    request: 'observe-reminder'
  });
  const observer = await openBoardConnection(
    config.stateDir,
    name,
    lane,
    join(config.stateDir, 'replacement-agent.key')
  );
  const get = async (path: string) => {
    const response = await fetch(observer.url + path, {
      headers: { authorization: 'Bearer ' + observer.token },
      timeout: false
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const before = (await get('/events')).cursor;
    const schedules = await phone({ button: target.control('Schedules') });
    const compose = await phone({ button: schedules.control('Schedule a message') });
    const preview = await phone({
      submit: compose.modal!.custom_id,
      fields: { body: marker, first: '1m', delivery: 'board' }
    });
    assert(JSON.stringify(preview.embeds).includes('Board only'));
    const confirm = preview.control('Confirm schedule');
    const approved = await phone({ button: confirm });
    assert(approved.content.includes('pending'));
    let after = before;
      let sent;
    const deadline = Date.now() + 90_000;
    while (!sent && Date.now() < deadline) {
      const page = await get('/events?' + new URLSearchParams({ after, wait: '20' }));
      sent = page.events.find((e: { message?: { text?: string } }) => e.message?.text === marker)?.message;
      after = page.cursor;
    }
    assert(
      sent?.schedule && sent.schedule.n === 0 && sent.noSync && sent.by.actor === boardPrincipal('discord:' + owner)
    );
    const repeated = await phone({ button: confirm });
    assert(repeated.content.includes('done') && repeated.content.includes(sent.schedule.id));
    const matches = (await get('/schedules?all=1')).schedules.filter((s: { text: string }) => s.text === marker);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].sent, 1);
    assert.equal(matches[0].last, sent.id);
    assert.equal((await get('/messages?channel=' + lane)).messages.filter((m: { text: string }) => m.text === marker).length, 1);
    return {
      task,
      sha256: sha,
      lane,
      schedule: sent.schedule.id,
      message: sent.id,
      author: sent.by.actor,
      ordinal: sent.schedule.n,
      boardOnly: sent.noSync,
      readBackActor: agent
    };
  } finally {
    await observer.close();
    await board.spaces!.revoke({ reader: { member: owner }, name, id: grant.id, request: 'withdraw-reminder-reader' });
  }
}
