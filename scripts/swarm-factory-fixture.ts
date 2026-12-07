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
  successor() {
    return execFileSync(
      'git',
      [
        '-C',
        this.directory,
        '-c',
        'user.name=Factory fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        'commit-tree',
        'HEAD^{tree}',
        '-p',
        this.head,
        '-m',
        'Advance fixture PR'
      ],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
      }
    ).trim();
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
  workflow(numbers: number[], time: number, head = this.head) {
    const stamp = new Date(time).toISOString();
    return {
      installation: { id: this.installation },
      repository: this.identity(),
      sender: { id: 379 },
      action: 'completed',
      workflow_run: {
        id: 501,
        workflow_id: 12,
        path: '.github/workflows/test.yml',
        status: 'completed',
        conclusion: 'failure',
        run_number: 1,
        run_attempt: 1,
        created_at: stamp,
        updated_at: stamp,
        head_sha: head,
        head_repository: this.identity(),
        pull_requests: numbers.map((number) => ({
          id: 1000 + number,
          number,
          head: { sha: head, repo: this.identity() },
          base: { repo: this.identity() }
        }))
      }
    };
  }
  deployment(number:number,time:number,sha=this.head,deploymentId=41,statusId=81,state='success') {
    const stamp=new Date(time).toISOString(), reported=new Date(time+1000).toISOString();
    const repo='https://api.github.com/repos/'+this.config.repository, url=repo+'/deployments/'+deploymentId;
    const actor={id:442,login:'fixture-deployer'};
    return {
      installation:{id:this.installation},repository:this.identity(),action:'created',sender:actor,
      deployment:{id:deploymentId,sha,ref:'feature-'+number,created_at:stamp,creator:actor,environment:'preview',
        repository_url:repo,url},
      deployment_status:{id:statusId,created_at:reported,creator:actor,state,environment:'preview',
        url:url+'/statuses/'+statusId,deployment_url:url,repository_url:repo,environment_url:'https://preview.example.test/deployments/'+deploymentId},
      workflow_run:{...this.workflow([number],time,sha).workflow_run,head_branch:'feature-'+number,url:repo+'/actions/runs/501'}
    };
  }
  review(number: number, opened: number, head: string | null = this.head) {
    const pr = this.item(number, opened, 'pull_request');
    return {
      installation: pr.installation,
      repository: pr.repository,
      sender: { id: 412, login: 'fixture-reviewer' },
      pull_request: pr.pull_request,
      action: 'submitted',
      review: {
        id: 901,
        user: { id: 412, login: 'fixture-reviewer' },
        state: 'approved',
        body: 'Reviewed the change.',
        commit_id: head,
        submitted_at: new Date(opened + 1000).toISOString()
      }
    };
  }
  comment(number: number, opened: number) {
    const stamp = new Date(opened + 2000).toISOString();
    const user = { id: 35613825, login: 'vercel[bot]', type: 'Bot' };
    let body = '[vc]: #fixture\n| Project | Deployment |\n| :--- | :--- |\n';
    body +=
      '| [preview](https://vercel.com/fixture/preview) | ![Building](https://vercel.com/static/status/building.svg) |';
    return {
      installation: { id: this.installation },
      repository: this.identity(),
      sender: user,
      action: 'created',
      issue: {
        id: 90000 + number,
        number,
        created_at: new Date(opened).toISOString(),
        pull_request: { url: 'https://api.github.com/repos/' + this.config.repository + '/pulls/' + number }
      },
      comment: { id: 701, user, body, created_at: stamp, updated_at: stamp }
    };
  }
  inline(number: number, opened: number) {
    const pr = this.review(number, opened);
    const stamp = new Date(opened + 4000).toISOString();
    return {
      installation: pr.installation,
      repository: pr.repository,
      sender: pr.sender,
      pull_request: pr.pull_request,
      action: 'created',
      comment: {
        id: 701,
        user: pr.sender,
        body: 'Keep the receipt here.',
        created_at: stamp,
        updated_at: stamp,
        path: 'src/receipts.ts',
        line: 12 as number | null,
        original_line: 11,
        side: 'RIGHT',
        commit_id: this.head,
        original_commit_id: this.head,
        in_reply_to_id: 700
      }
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
  const form = command === 'issue-form' || command === 'ci-form';
  let modalId: string | undefined;
  let content = '',
    flags: number | undefined;
  let controls: { custom_id: string; label: string; url?:string }[] = [];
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
    isButton: () => !!customId && !form,
    isModalSubmit: () => form,
    fields: { getTextInputValue: (key: string) => String(values[key] ?? '') },
    showModal: async (modal: { toJSON(): { custom_id: string } }) => { modalId = modal.toJSON().custom_id; },
    isStringSelectMenu: () => false,
    options: {
      getSubcommandGroup: () => (command === 'create' ? 'task' : 'factory'),
      getSubcommand: () => command,
      getInteger: (key: string) => values[key] ?? null,
      getString: (key: string) => values[key] ?? null,
      getUser: (key: string) => values[key] ? {id:String(values[key])} : null,
      getBoolean: () => false
    },
    deferUpdate: async () => {
      assert(!/^dx:factory:(subject|openissue):/.test(customId ?? ''), 'A public starter must open a new private response');
      flags = 64;
    },
    deferReply: async (v: any) => {
      flags = v?.flags;
    },
    reply: async (v: any) => respond(v),
    editReply: async (v: any) => respond(v)
  });
  if (command !== 'create' && !modalId) assert.equal(flags, 64, 'Factory interactions must be private');
  return { content, controls, ...(modalId && { modalId }) };
}
