import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Harness } from '../../src/forum-native.js';
import type { Site, Trial } from '../forum-conversation.js';

export type Caller = (args: string[]) => Promise<unknown>;
type Options = { forum: string; bot: string; file: string; preload?: string };

export function workerProcess(dir: string, { forum, bot, file, preload }: Options): Caller {
  const { PATH, HOME, TMPDIR, CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR } = process.env;
  const env = { PATH, HOME, TMPDIR, CODEX_HOME, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, XDG_RUNTIME_DIR,
    DISWARM_AGENT_FORUM_ID: forum, DISWARM_AGENT_BOT_ID: bot, DISWARM_AGENT_TOKEN_FILE: resolve(file) };
  const cli = join(import.meta.dir, '../../src/cli.ts');
  const command = [process.execPath, '--no-env-file', ...preload ? ['--preload', preload] : [], cli, 'agent'];
  return async args => {
    const child = Bun.spawn([...command, ...args], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe', timeout: 160000 });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(code, 0, 'Worker ' + args[0] + ' failed. Check the separate bot, forum permissions and local harness.');
    return JSON.parse(out);
  };
}

export async function verifyWorker(site: Pick<Site, 'actor' | 'guild' | 'forum'>, worker: string, run: Caller) {
  const { actor, guild, forum } = site;
  assert.notEqual(worker, actor, 'Choose a distinct responder');
  const identity = z.strictObject({
    me: z.literal(worker), guild: z.literal(guild), forum: z.literal(forum),
    chatTags: z.array(z.string().regex(/^[1-9]\d{16,19}$/)).optional()
  });
  assert(identity.safeParse(await run(['whoami'])).success, 'Wrong worker, guild or forum');
}

export async function restartTrial(site: Site, worker: string, harness: Harness, run: Caller): Promise<Extract<Trial, { mode: 'automatic' }>> {
  await verifyWorker(site, worker, run);
  return {
    mode: 'automatic', worker, timeoutMs: 15000, settleMs: 5000,
    restart: { harness, listen: (post, idle) => run(['listen', harness, '--from-bot', site.actor, '--post', post,
      '--limit', '1', '--wait-seconds', idle ? '0' : '35']) }
  };
}
