import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { DiscordAdapter } from '../src/discord.js';
import type { FactoryRepo } from '../src/factory-config.js';

export class FixtureRepository {
  readonly config: FactoryRepo;
  readonly directory: string;
  readonly head: string;
  private key = randomBytes(32).toString('hex');
  constructor(
    root: string,
    readonly name: string,
    readonly id: number,
    readonly installation: number,
    reopen = false
  ) {
    this.directory = join(root, name);

    const git = (args: string[]) =>
      execFileSync('git', ['-C', this.directory, '-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
      });
    if (!reopen) {
      mkdirSync(this.directory);
      git(['init', '--quiet', '--template=', '-b', 'main']);
      writeFileSync(join(this.directory, 'README.md'), name + ' fixture\n');
      git(['add', 'README.md']);
      git([
        '-c',
        'user.name=Factory fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'Seed disposable repository'
      ]);
    }
    this.head = git(['rev-parse', 'HEAD']).trim();
    this.config = {
      repository: 'fixture/' + name,
      repositoryId: id,
      installationId: installation,
      webhookSecretFile: join(root, name + '.key')
    };
    if (reopen) this.key = readFileSync(this.config.webhookSecretFile, 'utf8').trimEnd();
    else this.rotate();
  }
  rotate() {
    this.key = randomBytes(32).toString('hex');
    writeFileSync(this.config.webhookSecretFile, this.key + '\n', { mode: 0o600 });
  }
  identity() {
    return { id: this.id, full_name: this.config.repository };
  }
  item(number: number, time: number, kind: 'issue' | 'pull_request' = 'issue') {
    const stamp = new Date(time).toISOString();
    return {
      installation: { id: this.installation },
      repository: this.identity(),
      sender: { id: 379, login: 'fixture-member' },
      action: 'opened',
      [kind]: {
        id: 1000 + number,
        number,
        title: 'Aqua sky · 雲 ' + number,
        state: 'open',
        created_at: stamp,
        updated_at: stamp,
        user: { id: 701, login: 'fixture-author' },
        ...(kind === 'pull_request'
          ? { base: { repo: this.identity() }, head: { repo: this.identity(), sha: this.head }, merged: false }
          : {})
      }
    };
  }
  grant(action: string, time: number) {
    return {
      installation: { id: this.installation, app_id: 78, updated_at: new Date(time).toISOString() },
      action,
      sender: { id: 379 },
      ...(['added', 'removed'].includes(action)
        ? {
            repository_selection: 'selected',
            repositories_added: action === 'added' ? [this.identity()] : [],
            repositories_removed: action === 'removed' ? [this.identity()] : []
          }
        : {})
    };
  }
  headers(name: string, bytes: string, id: string = randomUUID()) {
    return {
      'content-type': 'application/json',
      'x-github-delivery': id,
      'x-github-event': name,
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', this.key).update(bytes).digest('hex')
    };
  }
  async send(port: number, name: string, body: unknown, id?: string) {
    const raw = JSON.stringify(body);
    const r = await fetch('http://127.0.0.1:' + port + '/github', {
      method: 'POST',
      body: raw,
      headers: this.headers(name, raw, id)
    });
    await r.arrayBuffer();
    return r.status;
  }
}

export async function scriptedFactoryInteraction(
  adapter: DiscordAdapter,
  guild: string,
  post: { id: string },
  member: string,
  command: string,
  values: Record<string, string | number> = {},
  customId?: string,
  request: string = randomUUID()
) {
  let content = '',
    flags: number | undefined;
  let controls: { custom_id: string; label: string }[] = [];
  const respond = (v: any) => {
    content = typeof v === 'string' ? v : v.content;
    controls = (v.components ?? []).flatMap((row: any) => row.toJSON().components);
    if (v.flags !== undefined) flags = v.flags;
  };
  await (adapter as any).interact({
    commandName: 'diswarm',
    guildId: guild,
    user: { id: member },
    channel: post,
    channelId: post.id,
    id: request,
    customId,
    isChatInputCommand: () => !customId,
    isButton: () => !!customId,
    isModalSubmit: () => false,
    isStringSelectMenu: () => false,
    options: {
      getSubcommandGroup: () => (command === 'create' ? 'task' : 'factory'),
      getSubcommand: () => command,
      getInteger: (key: string) => values[key] ?? null,
      getString: (key: string) => values[key] ?? null,
      getBoolean: () => false
    },
    deferUpdate: async () => {
      flags = 64;
    },
    deferReply: async (v: any) => {
      flags = v?.flags;
    },
    reply: async (v: any) => respond(v),
    editReply: async (v: any) => respond(v)
  });
  if (command !== 'create') assert.equal(flags, 64, 'Factory interactions must be private');
  return { content, controls };
}
