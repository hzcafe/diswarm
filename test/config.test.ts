import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConfig, swarmLaunchVersion } from '../src/config.js';
import { Store } from '../src/store.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test('fresh installs use Diswarm paths and upgrades reuse their original config, token and registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-upgrade-')); dirs.push(dir);
  const install = new URL('../src/install.ts', import.meta.url);
  const program = `import { configPath, defaultStateDirectory, discordToken, registryPath } from ${JSON.stringify(install.href)};
    console.log(JSON.stringify([configPath(), discordToken(), registryPath(defaultStateDirectory())]));`;
  const probe = (env: Record<string, string> = {}) => {
    const result = Bun.spawnSync([process.execPath, '-e', program], {
      cwd: dir, env: { XDG_STATE_HOME: dir, ...env }, stdout: 'pipe', stderr: 'pipe'
    });
    if (result.exitCode) throw Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  };
  expect(probe()).toEqual(['diswarm.config.json', null, join(dir, 'diswarm/diswarm.sqlite')]);
  const original = join(dir, 'discordex/discordex.sqlite');
  mkdirSync(join(dir, 'discordex'));
  await Bun.write(original, '');
  await Bun.write(join(dir, 'discordex.config.json'), '{}');
  expect(probe({ DISCORDEX_DISCORD_TOKEN: 'old' })).toEqual(['discordex.config.json', 'old', original]);
  await Bun.write(join(dir, 'diswarm.config.json'), '{}');
  expect(probe()).toEqual(['diswarm.config.json', null, original]);
  expect(probe({ DISCORDEX_CONFIG: 'explicit-old', DISWARM_CONFIG: 'explicit-new', DISCORDEX_DISCORD_TOKEN: 'old', DISWARM_DISCORD_TOKEN: 'new' }))
    .toEqual(['explicit-new', 'new', original]);
  mkdirSync(join(dir, 'diswarm'));
  expect(probe).toThrow('Set stateDir');
});
test('configuration requires explicit identities and rejects approvers outside the contributor list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-config-')); dirs.push(dir);
  const path = join(dir, 'config.json');
  const value = { guildId: '100000000000000001', channelId: '100000000000000002', allowedUserIds: ['100000000000000003'], approverUserIds: ['100000000000000004'] };
  await Bun.write(path, JSON.stringify(value));
  await expect(readConfig(path)).rejects.toThrow('Every approver');
  value.approverUserIds = [...value.allowedUserIds];
  await Bun.write(path, JSON.stringify(value));
  expect((await readConfig(path)).autoDiscover).toBe(true);
  await Bun.write(path, JSON.stringify({ ...value, verbosity: 'quiet' }));
  expect('verbosity' in await readConfig(path)).toBe(false); // Old settings are harmless.
  await Bun.write(path, JSON.stringify({ ...value, projectRoots: ['relative/path'] }));
  await expect(readConfig(path)).rejects.toThrow('absolute paths');
});

test('forum workers require an explicit launcher, pinned repository and finite capacity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-config-')); dirs.push(dir);
  const path = join(dir, 'config.json');
  const base = { guildId: '100000000000000001', channelId: '100000000000000002', allowedUserIds: ['100000000000000003'],
    approverUserIds: ['100000000000000003'], projectRoots: ['/projects'] };
  const swarm = { launcherUserIds: base.allowedUserIds, repository: '/git/project', revision: 'a'.repeat(40), workspaceRoot: '/projects/workers',
    permissionProfile: 'worker', maxWorkers: 2, timeoutMinutes: 5 };
  await Bun.write(path, JSON.stringify({ ...base, swarm }));
  await expect(readConfig(path)).rejects.toThrow('forum');
  const config = { ...base, boardForumId: '100000000000000004' };
  for (const invalid of [{...base,boardSpaces:true},{...config,boardSpaces:'yes'}]) {
    await Bun.write(path,JSON.stringify(invalid));
    await expect(readConfig(path)).rejects.toThrow(/boardSpaces|boardForumId/);
  }
  await Bun.write(path,JSON.stringify({...config,boardSpaces:true}));
  expect((await readConfig(path)).boardSpaces).toBe(true);
  for (const invalid of [{...base,boardRequireEnrollmentInvite:true},{...config,boardRequireEnrollmentInvite:'yes'}]) {
    await Bun.write(path,JSON.stringify(invalid));
    await expect(readConfig(path)).rejects.toThrow(/boardRequireEnrollmentInvite|boardForumId/);
  }
  await Bun.write(path,JSON.stringify({...config,boardRequireEnrollmentInvite:true}));
  expect((await readConfig(path)).boardRequireEnrollmentInvite).toBe(true);
  for (const invalid of [{...base,boardOperatorUserIds:base.allowedUserIds},{...config,boardOperatorUserIds:['100000000000000009']}]) {
    await Bun.write(path,JSON.stringify(invalid));
    await expect(readConfig(path)).rejects.toThrow('boardOperatorUserIds');
  }
  await Bun.write(path,JSON.stringify({...config,boardOperatorUserIds:base.allowedUserIds}));
  expect((await readConfig(path)).boardOperatorUserIds).toEqual(base.allowedUserIds);
  await Bun.write(path, JSON.stringify(config));
  expect((await readConfig(path)).swarm).toBeUndefined();
  await Bun.write(path, JSON.stringify({ ...config, swarm }));
  expect((await readConfig(path)).swarm).toEqual(swarm);
  await Bun.write(path, JSON.stringify({ ...config, swarm: { ...swarm, permissionProfile: undefined } }));
  const ordinary = (await readConfig(path)).swarm!;
  expect(ordinary.permissionProfile).toBeUndefined();
  const pullRequests = {repository:'owner/repo',repositoryId:100,baseBranch:'release/next',appId:10,installationId:21,botUserId:32,privateKeyFile:join(dir,'app.pem')};
  await Bun.write(path,JSON.stringify({...config,swarm:{...ordinary,pullRequests}}));
  const publication=(await readConfig(path)).swarm!;
  expect(publication.pullRequests).toEqual(pullRequests);
  expect(swarmLaunchVersion(publication)).toBe(swarmLaunchVersion(ordinary));
  for (const change of [{repository:'../repo'},{repository:'owner/..'},{baseBranch:'discordex/work'},{baseBranch:'diswarm/work'},{baseBranch:'release//next'},
    {baseBranch:'release/lock.lock'},{installationId:0},{botUserId:'32'},{privateKeyFile:join(swarm.workspaceRoot,'key')}]) {
    await Bun.write(path,JSON.stringify({...config,swarm:{...ordinary,pullRequests:{...pullRequests,...change}}}));
    await expect(readConfig(path)).rejects.toThrow();
  }
  const runtime = join(dir, 'codex'), alias = join(dir, 'current-codex');
  await Bun.write(runtime, 'test executable'); chmodSync(runtime, 0o700); symlinkSync(runtime, alias);
  await Bun.write(path, JSON.stringify({ ...config, swarm: { ...ordinary, codexExecutable: alias } }));
  const pinned = (await readConfig(path)).swarm!;
  expect(pinned.codexExecutable).toBe(realpathSync(runtime));
  expect(swarmLaunchVersion(pinned)).not.toBe(swarmLaunchVersion(ordinary));
  const wildcard = join(dir, 'codex*');
  await Bun.write(wildcard, 'test executable'); chmodSync(wildcard, 0o700);
  for (const change of [{ launcherUserIds: [] }, { launcherUserIds: ['100000000000000009'] }, { repository: 'repo' },
    { workspaceRoot: '/projects-elsewhere' }, { permissionProfile: ':workspace' }, { revision: 'main' }, { revision: [swarm.revision] },
    { maxWorkers: 0 }, { timeoutMinutes: 0 }, { timeoutMinutes: 36000 }, { codexExecutable: runtime },
    ...['relative', dir, path, wildcard].map(codexExecutable => ({ permissionProfile: undefined, codexExecutable }))]) {
    await Bun.write(path, JSON.stringify({ ...config, swarm: { ...swarm, ...change } }));
    await expect(readConfig(path)).rejects.toThrow();
  }
});

test('ownership is scoped to a state directory and preserves its channel association across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-claim-')); dirs.push(dir);
  const path = join(dir, 'discordex.sqlite');
  const context = 'guild/channel/socket';
  const store = new Store(path, context);
  try {
    expect(() => new Store(path, context)).toThrow('already running');
    const other = new Store(join(dir, 'second', 'discordex.sqlite'), 'another/channel/socket');
    other.close();
    const reader = new Store(path);
    try { expect(reader.getMeta('pid')).toBe(String(process.pid)); } finally { reader.close(); }
    expect(() => new Store(path, context)).toThrow('already running');
  } finally { store.close(); }
  expect(() => new Store(path, 'different/channel/socket')).toThrow('different Discord channel');
  new Store(path, context).close();
});

test('two processes racing to start have one owner and SIGKILL releases ownership despite PID reuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-race-')); dirs.push(dir);
  const path = join(dir, 'discordex.sqlite');
  const program = `
    import { Store } from ${JSON.stringify(import.meta.resolve('../src/store.ts'))};
    let store;
    try {
      store = new Store(process.argv[1], 'context');
      console.log('owner');
      await Bun.stdin.text();
    } catch (error) { console.log(error.message); }
    finally { store?.close(); }
  `;
  const start = () => Bun.spawn([process.execPath, '-e', program, path], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  const children = [start(), start()];
  try {
    const results = await Promise.all(children.map(async child => {
      const { value } = await child.stdout.getReader().read();
      return new TextDecoder().decode(value).trim();
    }));
    expect([...results].sort()).toEqual(['Diswarm is already running in this state directory.', 'owner']);
    const owner = children[results.indexOf('owner')]!;
    owner.kill('SIGKILL'); await owner.exited;
    const reader = new Store(path);
    try {
      expect(reader.getMeta('pid')).toBe(String(owner.pid));
      reader.db.query("UPDATE meta SET value = ? WHERE key = 'pid'").run(String(process.pid));
      const successor = new Store(path, 'context');
      try { expect(reader.getMeta('pid')).toBe(String(process.pid)); } finally { successor.close(); }
    } finally { reader.close(); }
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(children.map(child => child.exited));
  }
});

test('a legacy bridge claim is respected even after a modern process previously owned the directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-legacy-owner-')); dirs.push(dir);
  const path = join(dir, 'discordex.sqlite');
  const legacy = new Store(path);
  try {
    legacy.setMeta('pid', String(process.pid));
    expect(() => new Store(path, 'context')).toThrow('older bridge');
    legacy.db.exec("DELETE FROM meta WHERE key = 'pid'");
    new Store(path, 'context').close();
    legacy.setMeta('pidUsesOwnerLock', '1');
    legacy.setMeta('pid', String(process.pid));
    expect(legacy.getMeta('pidUsesOwnerLock')).toBeNull();
    expect(() => new Store(path, 'context')).toThrow('older bridge');
    legacy.db.exec("DELETE FROM meta WHERE key = 'pid'");
    new Store(path, 'context').close();
  } finally { legacy.close(); }
});

test('a failed upgrade rolls back its ownership claim and a dead legacy PID permits a retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-upgrade-')); dirs.push(dir);
  const path = join(dir, 'discordex.sqlite');
  const exited = Bun.spawnSync([process.execPath, '-e', '']);
  expect(exited.exitCode).toBe(0);
  const db = new Database(path, { create: true });
  try {
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE inputs (id TEXT PRIMARY KEY)");
    db.query("INSERT INTO meta VALUES ('pid', ?)").run(String(exited.pid));
    expect(() => new Store(path, 'context')).toThrow('no such column');
    expect(db.query('SELECT key, value FROM meta').all()).toEqual([{ key: 'pid', value: String(exited.pid) }]);
    db.exec('DROP TABLE inputs');
    new Store(path, 'context').close();
  } finally { db.close(); }
});

test('file sharing has its own roots and bounded configurable upload/cache limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-config-')); dirs.push(dir);
  const path = join(dir, 'config.json');
  const base = { guildId: '100000000000000001', channelId: '100000000000000002', allowedUserIds: ['100000000000000003'],
    approverUserIds: ['100000000000000003'], projectRoots: ['/root/dev'] };
  await Bun.write(path, JSON.stringify(base));
  expect((await readConfig(path)).artifacts).toMatchObject({ enabled: true, roots: [], maxFiles: 4 });
  await Bun.write(path, JSON.stringify({ ...base, artifacts: { enabled: false, roots: ['/tmp/reports'], maxFiles: 2 } }));
  expect((await readConfig(path)).artifacts).toMatchObject({ enabled: false, roots: ['/tmp/reports'], maxFiles: 2 });
  for (const artifacts of [{ enabled: 'yes' }, { roots: ['relative'] }, { maxFiles: 9 }, { maxFileBytes: -1 },
    { maxTotalBytes: 30 * 1024 * 1024 }, { cacheBytes: 1 }, { retentionDays: 0 }]) {
    await Bun.write(path, JSON.stringify({ ...base, artifacts }));
    await expect(readConfig(path)).rejects.toThrow();
  }
});

test('original media has independent validated size, retention and concurrency limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-config-')); dirs.push(dir);
  const path = join(dir, 'config.json');
  const base = { guildId: '100000000000000001', channelId: '100000000000000002', allowedUserIds: ['100000000000000003'], approverUserIds: ['100000000000000003'] };
  await Bun.write(path, JSON.stringify(base));
  expect((await readConfig(path)).inbound).toMatchObject({ maxFiles: 4, concurrency: 2, retentionDays: 7, maxCachedFiles: 4096 });
  for (const inbound of [{ concurrency: 0 }, { maxFiles: 9 }, { cacheBytes: 1 }, { maxTotalBytes: 1 }, { retentionDays: 0 }, { maxCachedFiles: 0 }]) {
    await Bun.write(path, JSON.stringify({ ...base, inbound })); await expect(readConfig(path)).rejects.toThrow();
  }
});

test('Factory configuration keeps webhook credentials outside worker repositories and resolves host path aliases',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'dx-factory-config-'));dirs.push(dir);
  const member='100000000000000003',path=join(dir,'config.json'),alias=join(dir,'checkout-alias');
  const registered={repository:'https://github.com/Example/Repo.git',repositoryId:12,installationId:13,webhookSecretFile:join(dir,'host.key')};
  const config={guildId:'100000000000000001',channelId:'100000000000000002',boardForumId:'100000000000000005',
    allowedUserIds:[member],approverUserIds:[member],boardOperatorUserIds:[member],
    swarm:{repository:join(dir,'repo'),workspaceRoot:join(dir,'workers'),launcherUserIds:[member],revision:'a'.repeat(40),maxWorkers:1,timeoutMinutes:10},
    factory:{repositories:[registered],port:37500}};
  await Bun.write(path,JSON.stringify(config));
  expect((await readConfig(path)).factory?.repositories[0]?.repository).toBe('example/repo');
  const {mkdirSync}=await import('node:fs');
  mkdirSync(config.swarm.workspaceRoot);symlinkSync(config.swarm.workspaceRoot,alias);
  for(const secret of [join(config.swarm.repository,'secret'),join(alias,'future.key')]){
    await Bun.write(path,JSON.stringify({...config,factory:{...config.factory,repositories:[{...registered,webhookSecretFile:secret}]}}));
    await expect(readConfig(path)).rejects.toThrow('outside');
  }
});
