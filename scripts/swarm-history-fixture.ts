import { readBundleManifest } from '../src/msgboard-bundle.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import {boardCli,type BoardService} from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumHistory({ board, config, rest, channel, owner, name, task, patchSha256 }: {
  board: BoardService;
  config: Config;
  rest: REST;
  channel: string;
  owner: string;
  name: string;
  task: string;
  patchSha256: string;
}) {
  const path = 'archive/illustration';
    const forum = config.boardForumId!;
  const localConfig = join(config.stateDir, 'history-local-config.json');
  await writeFile(
    localConfig,
    JSON.stringify({
      guildId: config.guildId,
      channelId: channel,
      boardForumId: forum,
      boardSpaces: true,
      stateDir: config.stateDir,
      allowedUserIds: [owner],
      approverUserIds: [owner],
      boardOperatorUserIds: [owner]
    }),
    { mode: 0o600 }
  );
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../src/cli.ts'),
      'board',
      'prepare-history',
      join(import.meta.dir, '../test/fixtures/msgboard-public-channel.zip')
    ],
    {
      env: { ...process.env, DISWARM_CONFIG: localConfig },
      stdout: 'pipe',
      stderr: 'pipe'
    }
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ]);
  assert.equal(code, 0, err);
  const prepared = JSON.parse(out);
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum, channel, owner });
  const manager = await phone({ command: 'space', strings: { board: name } });
  const form = await phone({ button: manager.control('Create channel') });
  const home = await phone({ submit: form.modal!.custom_id, fields: { path, audience: 'inherited' } });
  const prepare = await phone({ button: home.control('Import history') });
  const preview = await phone({ submit: prepare.modal!.custom_id, fields: { digest: prepared.digest } });
  const report = JSON.parse(preview.files[0]!.attachment.toString());
  assert.equal(report.counts.messages, 3);
  const apply = preview.control('Import this history');
  const confirmed = await phone({ button: apply });
  assert(confirmed.content.includes('History imported'));
  const imported = await phone({ button: confirmed.control('Channel') });
  assert.deepEqual(
    imported.embeds.map((e) => e.title!.split(' · ').at(-1)),
    ['h1', 'h3', 'h2']
  );
  const doc = await phone({ button: imported.control('Channel document') });
  assert.equal(doc.embeds[0]!.description, 'Current doc');
  const search = await phone({ button: imported.control('Search archive') });
  const hits = await phone({ submit: search.modal!.custom_id, fields: { query: 'nested' } });
  const nested = await phone({ select: hits.control('Open a message'), values: ['0'] });
  const parent = await phone({ button: nested.control('Parent message') });
  assert.equal(parent.embeds[0]!.description, 'reply');
  const root = await phone({ button: parent.control('Parent message') });
  assert(root.embeds[0]!.description!.includes('@all @operator'));
  const storage = await phone({ select: root.control('Download a file'), values: ['1'] });
  const fileSha256 = createHash('sha256').update(storage.files[0]!.attachment).digest('hex');
  assert.equal(fileSha256, 'dd25bead90903b9fc27406f642b27f1919e4f22a2b5a4ae0969a59f59d84e8ea');
  const live = await board.spaces!.post({
    reader: { member: owner },
    name,
    path,
    text: 'Live entry after reviewed import',
    request: 'after-import'
  });
  const archivedBounds=[new Date(0).toISOString(),new Date(400000).toISOString()];
  const stats=async(target:string,bounds:string[]=[])=>JSON.parse(await boardCli(config.stateDir,['analytics',owner,'space',name,target,...bounds]));
  const archived=await stats(path,archivedBounds);
  assert.deepEqual([archived.messages.messages,archived.messages.people,archived.messages.agents,archived.interactions.total],[3,2,1,2]);
  assert.equal(archived.coverage.archivedMessagesWithoutMentionRecords,3);
  assert.equal(archived.responses.requests,0);
  const current=await stats(path);
  assert.equal(current.messages.messages,1);
  const manifest=await readBundleManifest(config.stateDir,forum,prepared.digest);
  const times=manifest.attachments.map(f=>f.created_at*1000);
  const fileWindow=[new Date(Math.floor(Math.min(...times))).toISOString(),new Date(Math.ceil(Math.max(...times))+1).toISOString()];
  const publishedFiles=(await stats(path,fileWindow)).files;
  assert.deepEqual([publishedFiles.count,publishedFiles.bytes],[2,27]);
  const panel=await phone({button:imported.control('Channel analytics')});
  assert(panel.content.includes('Board message analytics'));
  const daily=await phone({button:panel.control('Daily')});
  assert(daily.content.includes('words'));
  const boardPanel=await phone({command:'space',strings:{board:name}});
  assert((await phone({button:boardPanel.control('Board analytics')})).content.includes('Readable channels'));
  const analytics={archivedBounds,messages:archived.messages,interactions:archived.interactions,coverage:archived.coverage,currentMessages:current.messages.messages,fileWindow,publishedFiles};
  const exportPreview = await phone({ button: imported.control('Export history') });
  assert(exportPreview.content.includes('4 messages'));
  const exported = await phone({ button: exportPreview.control('Download ZIP') });
  assert.equal(exported.files[0]!.name, 'channel-history.zip');
  const exportBytes = exported.files[0]!.attachment;
  const exportSha256 = createHash('sha256').update(exportBytes).digest('hex');
  await writeFile(join(config.stateDir, 'channel-history.zip'), exportBytes, { flag: 'wx', mode: 0o600 });
  const replay = await phone({ button: apply });
  assert(replay.content.includes('Previously imported'));
  assert.equal(JSON.parse(replay.files[0]!.attachment.toString()).applied, false);
  const checkedForumMessages = await verifyPrivateForumBodies(rest, channel, [
    root.embeds[0]!.description!,
    'Current doc'
  ]);
  assert(!JSON.stringify(board.tasks.events(0, task)).includes(root.embeds[0]!.description!));
  return {
    task,
    channel,
    board: name,
    path,
    digest: prepared.digest,
    counts: report.counts,analytics,
    order: ['h1', 'h3', 'h2'],
    chain: ['h3', 'h2', 'h1'],
    doc: 'Current doc',
    fileSha256,
    exportSha256,
    live: live.id,
    replayCreated: false,
    checkedForumMessages,
    patchSha256
  };
}
