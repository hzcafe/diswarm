import assert from 'node:assert/strict';
import { boardCli, type BoardService } from '../src/board-service.js';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { verifyPrivateForumBodies } from './swarm-chat-fixture.js';
import type { REST } from 'discord.js';
import type { Config } from '../src/config.js';
import { profilePhone } from './swarm-profile-fixture.js';
import type { startLinearFixture } from './swarm-linear-fixture.js';

export async function exerciseLinearMirror(
  board: () => BoardService,
  config: Config,
  post: string,
  owner: string,
  agent: string,
  remote: ReturnType<typeof startLinearFixture>,
  marker: string
) {
  const { source } = remote,
    name = source.board,
    path = source.channel,
    who = { member: owner };
  const spaces = () => board().spaces!,
    port = () => spaces().linearMirrors!.port!;
  const spec = { channel: path, agent, key: source.installation, platform: 'linear', destination: '-' };
  const device = profilePhone(board, config, post, owner);
  await spaces().channel(who, name, path, true, 'linear-mirror-channel');
  const home = await device({ command: 'space', strings: { board: name, path } });
  const list = await device({ button: home.control('Integrations') });
  const add = await device({ button: list.control('Add integration') });
  const preview = await device({ submit: add.modal.custom_id, fields: { ...spec } });
  const active = await device({ button: preview.control('Approve integration') });
  const inspect = await device({ select: active.control('Inspect an installation'), values: ['0'] });
  const grant = JSON.parse(inspect.files[0].attachment).grant;
  const settings = await device({ button: inspect.control('Linear mirror') });
  assert(JSON.stringify(settings.embeds).includes('everyone with access'));
  const send = (event: ReturnType<typeof remote.event>, id?: string, bad = false) =>
    remote.send(port(), event, id, bad);
  assert.equal(await send(remote.event('Issue', 'create')), 404);
  const enabled = await device({ button: settings.control('Start mirroring') });
  assert(enabled.control('Stop mirroring'));
  const info = async () => (await spaces().integrationStatus(who, name, path))[0]!.linearMirror!;
  let imported = 0;
  const settle = async (n: number) => {
    const deadline = Date.now() + 25000;
    imported += n;
    while (Date.now() < deadline) {
      const v = await info();
      if (v.counts.imported === imported) return;
      if (v.counts.failed) throw Error('Linear mirror delivery failed');
      await Bun.sleep(100);
    }
    throw Error('Mirror did not settle: ' + JSON.stringify(await info()));
  };
  remote.mirrorIssue.description = marker;
  const parent = remote.addComment(120, 'Choose a preview ' + marker),
    child = remote.addComment(121, 'First frame ' + marker, 120);
  const event = remote.event('Comment', 'create', child);
  assert.equal(await send(event, 'first', true), 401);
  assert.equal(await send({ ...event, webhookTimestamp: Date.now() - 180000 }, 'expired'), 401);
  assert.equal(await remote.send(port(), { ...event, organizationId: crypto.randomUUID() }, 'foreign'), 204);
  assert.equal(await send(event, 'first'), 202);
  assert.equal(await send(event, 'first'), 202);
  await settle(1);
  const threads = await spaces().threads(who, name, path);
  assert.equal(threads.items.length, 1);
  const root = threads.items[0]!.id;
  const view = await spaces().thread(who, name, path, root);
  assert.equal(view.items.length, 2);
  assert.equal(view.items[0]!.replyTo, root);
  assert.equal(view.items[1]!.replyTo, view.items[0]!.id);
  assert(view.root.text.includes(marker));
  const rootPhone = await device({ command: 'space', strings: { board: name, path } });
  assert(JSON.stringify(rootPhone.embeds).includes(marker));
  remote.mirrorIssue.title = 'Preview chosen';
  remote.mirrorIssue.labels.nodes = [{ name: 'approved' }];
  remote.mirrorIssue.priorityLabel = 'No priority';
  remote.mirrorIssue.updatedAt = new Date(Date.now() + 1000).toISOString();
  const change = remote.event('Issue', 'update');
  assert.equal(await send(change, 'update'), 202);
  await settle(1);
  const edited = await spaces().thread(who, name, path, root);
  assert(edited.root.text.includes('Preview chosen'));
  const history = await device({ command: 'space', strings: { board: name, path } });
  const chooser = history.controls.find((c: any) => c.placeholder === 'Open a message');
  const option = chooser.options.find((o: any) => o.label.startsWith(root + ' ·'));
  const detail = await device({ select: chooser.custom_id, values: [option.value] });
  assert(
    detail.content.includes('tag.approved=approved') &&
      !detail.content.includes('tag.preview') &&
      !detail.content.includes('priority=')
  );
  const message = await spaces().message(who, name, path, root);
  assert('labels' in message);
  assert.equal(message.labels.state, 'started');
  assert.equal(message.labels.issue, 'ENG-100');
  const item = remote.mirrorComments.get(child)!;
  item.body = 'Final clip ' + marker;
  item.updatedAt = new Date(Date.now() + 2000).toISOString();
  assert.equal(await send(remote.event('Comment', 'update', child), 'edit'), 202);
  await settle(1);
  assert.equal((await spaces().thread(who, name, path, root)).items[1]!.text, item.body);
  assert.equal(await send(remote.event('Comment', 'remove', parent), 'remove'), 202);
  await settle(1);
  // Deliver the parent's create after its removal. The parent stays deleted and its imported child stays in the original thread.
  assert.equal(await send(remote.event('Comment', 'create', parent), 'late'), 202);
  await settle(1);
  const after = await spaces().thread(who, name, path, root);
  assert(after.items[0]!.deleted);
  assert.equal(after.items[1]!.replyTo, after.items[0]!.id);
  remote.mirrorComments.delete(parent);
  item.body = 'Attached after deletion ' + marker;
  item.updatedAt = new Date(Date.now() + 3000).toISOString();
  assert.equal(await send(remote.event('Comment', 'update', child), 'after-parent-deletion'), 202);
  await settle(1);
  const surviving = (await spaces().thread(who, name, path, root)).items[1]!;
  assert.equal(surviving.text, item.body);
  assert.equal(surviving.replyTo, after.items[0]!.id);
  await device({ button: enabled.control('Stop mirroring') });
  assert.equal(await send(remote.event('Issue', 'update')), 404);
  const stale = await device({ button: settings.control('Start mirroring') });
  assert.match(stale.content, /reopen/i);
  await spaces().revoke(who, name, grant, 'linear-mirror-revoke');
  return {
    board: name,
    path,
    grant,
    root,
    parent: after.items[0]!.id,
    child: after.items[1]!.id,
    imports: imported,
    marker
  };
}

export async function verifyForumLinearMirror(
  board: BoardService,
  config: Config,
  rest: REST,
  owner: string,
  proof: {
    channel: string;
    task: string;
    agent: string;
    board: string;
    path: string;
    reviewedPatchSha256: string;
    protocol?: { reply: string; file: string; bytes: number };
  },
  remote: ReturnType<typeof startLinearFixture>
) {
  const { channel: post, task, agent, protocol, reviewedPatchSha256: patchSha256 } = proof;
  assert(protocol);
  const marker = 'Private Linear mirror · ' + task + ' · ' + patchSha256;
  const r = await exerciseLinearMirror(() => board, config, post, owner, agent, remote, marker);
  const grant = await board.spaces!.grant(
    { member: owner },
    proof.board,
    proof.path,
    'agent:' + agent,
    'reader',
    'mirror-evidence'
  );
  const file = join(config.stateDir, 'mirror-reviewed.patch');
  try {
    await boardCli(config.stateDir, [
      'space',
      'file',
      proof.board,
      proof.path,
      protocol.reply,
      protocol.file,
      '--credential-file',
      join(config.stateDir, 'replacement-agent.key'),
      '--output',
      file
    ]);
    assert.equal(
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex'),
      patchSha256
    );
  } finally {
    await board.spaces!.revoke({ member: owner }, proof.board, grant.id, 'mirror-evidence-end');
  }
  const checkedForumMessages = await verifyPrivateForumBodies(rest, post, [marker]);
  return {
    ...r,
    task,
    post,
    agent,
    reviewed: protocol.reply,
    file: protocol.file,
    bytes: protocol.bytes,
    patchSha256,
    checkedForumMessages
  };
}
