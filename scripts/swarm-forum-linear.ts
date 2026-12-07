import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import type { REST } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { profilePhone } from './swarm-profile-fixture.js';
import { verifyPrivateForumBodies } from './swarm-chat-fixture.js';
import type { startLinearFixture } from './swarm-linear-fixture.js';

export async function verifyForumLinear(
  board: BoardService,
  config: Config,
  rest: REST,
  owner: string,
  proof: {
    board: string;
    task: string;
    channel: string;
    agent: string;
    path: string;
    reviewedPatchSha256: string;
    protocol?: { reply: string; file: string; bytes: number };
  },
  provider: ReturnType<typeof startLinearFixture>
) {
  const { board: name, task, channel: post, agent, reviewedPatchSha256: sha256, protocol } = proof;
  assert(protocol);
  const spaces = board.spaces!,
    viewer = { member: owner },
    path = provider.source.channel;
  const spec = { key: provider.source.installation, platform: 'linear', agent, channel: path, destination: '-' };
  const privateMarker = 'Private Linear source · ' + task + ' · ' + sha256;
  provider.setMarker(privateMarker);
  const device = profilePhone(() => board, config, post, owner);
  await spaces.channel(viewer, name, path, true, 'linear-channel');
  const home = await device({ command: 'space', strings: { board: name, path } });
  const integrations = await device({ button: home.control('Integrations') });
  const create = await device({ button: integrations.control('Add integration') });
  const preview = await device({ submit: create.modal.custom_id, fields: { ...spec } });
  const active = await device({ button: preview.control('Approve integration') });
  const inspect = await device({ select: active.control('Inspect an installation'), values: ['0'] });
  const grant = JSON.parse(inspect.files[0].attachment).grant;
  const form = await device({ button: inspect.control('Read Linear source') });
  const team = await device({ submit: form.modal.custom_id, fields: { target: 'ENG' } });
  const more = await device({ button: team.control('More issues') });
  assert.equal(JSON.parse(more.files[0].attachment).issues.length, 3);
  const first = await device({ select: team.control('Open a Linear issue'), values: ['0'] });
  const firstData = JSON.parse(first.files[0].attachment);
  assert.equal(firstData.issue.description, privateMarker);
  const page = await device({ button: first.control('More comments') });
  const nextData = JSON.parse(page.files[0].attachment);
  assert.equal(nextData.comments[0].parent.id, firstData.comments.at(-1).id);
  const key = join(config.stateDir, 'replacement-agent.key');
  const worker = (target: string, ...args: string[]) =>
    boardCli(config.stateDir, [
      'space',
      'linear-read',
      name,
      path,
      spec.key,
      target,
      '--credential-file',
      key,
      ...args
    ]).then(JSON.parse);
  const project = await worker('https://linear.app/pilot/project/previews-' + provider.project.slugId);
  const issue = await worker(project.issues[0].identifier);
  assert.equal(issue.issue.description, privateMarker);
  assert.deepEqual((await worker('ENG-100', '--cursor', issue.next)).comments, nextData.comments);
  assert.equal((await spaces.history(viewer, name, path)).items.length, 0);
  const file = join(config.stateDir, 'linear-reviewed.patch');
  const evidenceGrant = await spaces.grant(
    viewer,
    name,
    proof.path,
    'agent:' + agent,
    'reader',
    'linear-read-evidence'
  );
  try {
    await boardCli(config.stateDir, [
      'space',
      'file',
      name,
      proof.path,
      protocol.reply,
      protocol.file,
      '--credential-file',
      key,
      '--output',
      file
    ]);
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), sha256);
  } finally {
    await spaces.revoke(viewer, name, evidenceGrant.id, 'linear-withdraw-evidence');
  }
  await spaces.revoke(viewer, name, grant, 'linear-withdraw');
  await assert.rejects(worker('ENG-100'), /unavailable/i);
  const replacement = await spaces.install(viewer, name, spec, 'linear-renew');
  const stale = await device({ button: first.control('More comments') });
  assert.match(stale.content, /unavailable|reopen/i);
  await assert.rejects(worker('ENG-100', '--cursor', issue.next), /fresh page/);
  assert.equal((await worker('ENG-100')).issue.id, provider.issueId);
  await spaces.revoke(viewer, name, replacement.id, 'linear-finish');
  const checkedForumMessages = await verifyPrivateForumBodies(rest, post, [privateMarker]);
  return {
    task,
    post,
    board: name,
    path,
    agent,
    key: spec.key,
    grant,
    replacement: replacement.id,
    issueId: provider.issueId,
    reviewed: protocol.reply,
    file: protocol.file,
    bytes: protocol.bytes,
    patchSha256: sha256,
    comments: firstData.comments.length + nextData.comments.length,
    privateMarkerSha256: createHash('sha256').update(privateMarker).digest('hex'),
    requests: provider.requests,
    checkedForumMessages
  };
}
