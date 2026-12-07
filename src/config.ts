import { sha256Json } from './digest.js';
import { linearSources, type LinearSource } from './board-linear.js';
import { factoryConfig, type FactoryConfig } from './factory-config.js';
import { configPath, defaultStateDirectory } from './install.js';
import { readHarnessConfig, type HarnessConfig } from './harness-config.js';
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface ArtifactConfig {
  enabled: boolean;
  roots: string[];
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  cacheBytes: number;
  retentionDays: number;
}
export const defaultArtifacts: ArtifactConfig = {
  enabled: true, roots: [], maxFiles: 4, maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024, cacheBytes: 128 * 1024 * 1024, retentionDays: 7,
};

export interface InboundConfig {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  cacheBytes: number;
  retentionDays: number;
  concurrency: number;
  maxCachedFiles: number;
}
export const defaultInbound: InboundConfig = {
  maxFiles: 4, maxFileBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
  cacheBytes: 512 * 1024 * 1024, retentionDays: 7, concurrency: 2, maxCachedFiles: 4096,
};

export interface SwarmConfig {
  launcherUserIds: string[];
  repository: string;
  revision: string;
  workspaceRoot: string;
  permissionProfile?: string;
  codexExecutable?: string;
  /** Run read-only workers (Review run roles and issue triage) on Claude Code through the Agent SDK. Without it they run on Codex. */
  reviewProvider?: 'claude';
  /** Run writable workers (implementers, independent reviewers, planners, issue and revision work) on Claude Code. Without it they run on Codex. */
  implementerProvider?: 'claude';
  maxWorkers: number;
  timeoutMinutes: number;
  pullRequests?: PullRequestConfig;
}
export interface PullRequestConfig {
  repository: string;
  repositoryId: number;
  baseBranch: string;
  appId: number;
  installationId: number;
  botUserId: number;
  privateKeyFile: string;
}
export function pullRequestTarget(c: PullRequestConfig) {
  return sha256Json([
    c.repository,
    c.repositoryId,
    c.baseBranch,
    c.appId,
    c.installationId,
    c.botUserId,
    c.privateKeyFile
  ]).slice(0, 24);
}
async function resolvedDirectory(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await resolvedDirectory(dirname(path)), basename(path));
  }
}
export function swarmLaunchVersion(config: SwarmConfig): string {
  return sha256Json(['recorded-discussion-v1', config.repository, config.revision, config.workspaceRoot,
    config.permissionProfile, config.maxWorkers, config.timeoutMinutes, ...(config.codexExecutable ? [config.codexExecutable] : []),
    ...(config.reviewProvider ? ['review:' + config.reviewProvider] : []),
    ...(config.implementerProvider ? ['implement:' + config.implementerProvider] : [])]).slice(0, 20);
}
export interface Config {
  harnesses?: HarnessConfig;
  guildId: string;
  channelId: string;
  boardForumId?: string;
  boardNotes?: boolean;
  boardSpaces?: boolean;
  boardLinearWebhookPort?: number;
  boardLinearSources?: LinearSource[];
  boardRequireEnrollmentInvite?: boolean;
  boardDirectMessages?: boolean;
  factory?: FactoryConfig;
  boardOperatorUserIds?: string[];
  swarm?: SwarmConfig;
  allowedUserIds: string[];
  approverUserIds: string[];
  autoDiscover: boolean;
  projectRoots: string[];
  socketPath: string;
  stateDir: string;
  artifacts?: ArtifactConfig;
  inbound?: InboundConfig;
}
export function defaultSocket(): string {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control/app-server-control.sock');
}
export async function readConfig(path = configPath()): Promise<Config> {
  const value = await Bun.file(path).json();
  const snowflake = (v: unknown) => typeof v === 'string' && /^\d{17,20}$/.test(v);
  for (const key of ['guildId', 'channelId']) {
    if (!snowflake(value[key])) throw new Error(`${key} must be a Discord ID string in ${path}`);
  }
  if (value.boardDirectMessages !== undefined && typeof value.boardDirectMessages !== 'boolean') throw Error('boardDirectMessages must be a boolean');
  if (value.boardDirectMessages && !value.boardForumId) throw Error('Board direct messages require boardForumId');
  if (value.boardRequireEnrollmentInvite !== undefined && typeof value.boardRequireEnrollmentInvite !== 'boolean') throw Error('boardRequireEnrollmentInvite must be a boolean');
  if (value.boardRequireEnrollmentInvite && !value.boardForumId) throw Error('Enrollment invitations require boardForumId');
  if (value.boardLinearWebhookPort !== undefined && (!Number.isSafeInteger(value.boardLinearWebhookPort) ||
    value.boardLinearWebhookPort < 0 || value.boardLinearWebhookPort > 65535)) throw Error('Use a valid loopback TCP port for boardLinearWebhookPort.');
  if (value.boardSpaces !== undefined && typeof value.boardSpaces !== 'boolean') throw new Error('boardSpaces must be a boolean');
  if (value.boardSpaces && !value.boardForumId) throw new Error('Named Boards require boardForumId');
  if (value.boardNotes !== undefined && typeof value.boardNotes !== 'boolean') throw new Error('boardNotes must be a boolean');
  if (value.boardForumId !== undefined && (!snowflake(value.boardForumId) || value.boardForumId === value.channelId))
    throw new Error('boardForumId must be a separate Discord forum channel ID');
  for (const key of ['allowedUserIds', 'approverUserIds']) {
    if (!Array.isArray(value[key]) || !value[key].length || !value[key].every(snowflake)) {
      throw new Error(`${key} must contain at least one Discord user ID`);
    }
  }
  if (value.boardOperatorUserIds!==undefined && (!value.boardForumId || !Array.isArray(value.boardOperatorUserIds) ||
      !value.boardOperatorUserIds.every((id:unknown)=>snowflake(id) && value.allowedUserIds.includes(id))))
    throw new Error('boardOperatorUserIds requires a boardForumId and permitted contributor IDs');
  const factory = factoryConfig(value.factory, value.boardForumId, value.boardOperatorUserIds);
  if (!value.approverUserIds.every((id: string) => value.allowedUserIds.includes(id))) {
    throw new Error('Every approver must also appear in allowedUserIds');
  }
  // A swarm needs Codex unless both kinds of worker are set to run on Claude.
  const swarmNeedsCodex = Boolean(value.swarm) && !(value.swarm?.implementerProvider === 'claude' && value.swarm?.reviewProvider === 'claude');
  const harnesses = readHarnessConfig(value.harnesses, value.allowedUserIds, swarmNeedsCodex);
  const projectRoots = value.projectRoots ?? [];
  if (!Array.isArray(projectRoots) || !projectRoots.every((p: unknown) => typeof p === 'string' && isAbsolute(p))) {
    throw new Error('projectRoots must be an array of absolute paths (empty means all projects)');
  }
  if (value.autoDiscover !== undefined && typeof value.autoDiscover !== 'boolean') throw new Error('autoDiscover must be a boolean');
  const swarm = value.swarm as SwarmConfig | undefined;
  if (swarm !== undefined) {
    if (!value.boardForumId || !swarm || !Array.isArray(swarm.launcherUserIds) || !swarm.launcherUserIds.length ||
        !swarm.launcherUserIds.every(id => value.allowedUserIds.includes(id))) throw new Error('swarm requires a board forum and configured launcher user IDs');
    if (typeof swarm.repository !== 'string' || !isAbsolute(swarm.repository) || typeof swarm.workspaceRoot !== 'string' || !isAbsolute(swarm.workspaceRoot))
      throw new Error('swarm.repository and swarm.workspaceRoot must be absolute paths');
    if (projectRoots.length && !projectRoots.some((root: string) => resolve(swarm.workspaceRoot) === resolve(root) ||
      resolve(swarm.workspaceRoot).startsWith(join(resolve(root), '/')))) throw new Error('swarm.workspaceRoot must be in projectRoots');
    if (typeof swarm.revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(swarm.revision) ||
        (swarm.permissionProfile !== undefined && (typeof swarm.permissionProfile !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(swarm.permissionProfile))))
      throw new Error('swarm requires a full Git commit ID and a valid permissionProfile when supplied');
    if (swarm.pullRequests !== undefined) {
      const p = swarm.pullRequests;
      if (!p || typeof p.repository!=='string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(p.repository) ||
          ['.','..'].includes(p.repository.split('/')[1]!) ||
          ![p.appId,p.installationId,p.repositoryId,p.botUserId].every(n=>Number.isSafeInteger(n)&&n>0) ||
          typeof p.baseBranch!=='string' || !/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/.test(p.baseBranch) ||
          p.baseBranch.includes('..') || p.baseBranch.split('/').some(s=>!s || s.startsWith('.') || s.endsWith('.lock')) ||
          p.baseBranch.endsWith('.') || ['diswarm', 'discordex'].includes(p.baseBranch.split('/')[0]!) ||
          typeof p.privateKeyFile!=='string' || !isAbsolute(p.privateKeyFile))
        throw new Error('Configure a GitHub repository and numeric identity, base branch, App and installation IDs, bot user ID and absolute private key path.');
      const path=resolve(p.privateKeyFile);
      const directories = await Promise.all([swarm.repository,swarm.workspaceRoot].map(root=>resolvedDirectory(resolve(root))));
      if (directories.some(root=>{const rel=relative(root,path); return rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);}))
        throw new Error('Keep the GitHub App signing key outside the registered repository and worker checkouts.');
    }
    if (swarm.reviewProvider !== undefined && (swarm.reviewProvider !== 'claude' || !harnesses?.claudeSdk))
      throw new Error('swarm.reviewProvider "claude" requires harnesses.claudeSdk, which supplies the Claude Code executable and sign-in.');
    if (swarm.implementerProvider !== undefined && (swarm.implementerProvider !== 'claude' || !harnesses?.claudeSdk))
      throw new Error('swarm.implementerProvider "claude" requires harnesses.claudeSdk, which supplies the Claude Code executable and sign-in.');
    if (swarm.codexExecutable !== undefined) {
      if (swarm.permissionProfile) throw new Error('Configure the Codex executable in the selected permissionProfile');
      if (typeof swarm.codexExecutable !== 'string' || !isAbsolute(swarm.codexExecutable))
        throw new Error('swarm.codexExecutable must be an absolute executable file path');
      const executable = await realpath(swarm.codexExecutable);
      if (/[*?\[\]{}\\]/.test(executable) || !(await stat(executable)).isFile())
        throw new Error('swarm.codexExecutable must name a single regular executable file');
      await access(executable, constants.X_OK);
      swarm.codexExecutable = executable;
    }
    if (!Number.isSafeInteger(swarm.maxWorkers) || swarm.maxWorkers < 1 || !Number.isSafeInteger(swarm.timeoutMinutes) || swarm.timeoutMinutes < 1 ||
        swarm.timeoutMinutes > Math.floor(0x7fffffff / 60000)) throw new Error('Supply positive swarm.maxWorkers and timeoutMinutes within the timer range');
  }
  const socketPath = value.socketPath ?? defaultSocket();
  const stateDir = value.stateDir ?? defaultStateDirectory();
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) throw new Error('socketPath must be absolute');
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw new Error('stateDir must be absolute');
  const supplied = value.artifacts ?? {};
  if (typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('artifacts must be an object');
  const artifacts: ArtifactConfig = { ...defaultArtifacts, ...supplied };
  if (typeof artifacts.enabled !== 'boolean') throw new Error('artifacts.enabled must be a boolean');
  if (!Array.isArray(artifacts.roots) || !artifacts.roots.every((p: unknown) => typeof p === 'string' && isAbsolute(p))) {
    throw new Error('artifacts.roots must contain absolute paths');
  }
  const limits = { maxFiles: 8, maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024,
    cacheBytes: 1024 * 1024 * 1024, retentionDays: 365 };
  for (const [key, max] of Object.entries(limits)) {
    const v = artifacts[key as keyof typeof limits];
    if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new Error(`artifacts.${key} must be a whole number from 1 to ${max}`);
  }
  if (artifacts.maxFileBytes > artifacts.maxTotalBytes || artifacts.maxTotalBytes > artifacts.cacheBytes) {
    throw new Error('Artifact limits must satisfy maxFileBytes <= maxTotalBytes <= cacheBytes');
  }
  const suppliedInbound = value.inbound ?? {};
  if (typeof suppliedInbound !== 'object' || Array.isArray(suppliedInbound)) throw new Error('inbound must be an object');
  const inbound: InboundConfig = { ...defaultInbound, ...suppliedInbound };
  const inboundMaxima = { maxFiles: 8, maxFileBytes: 128 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024,
    cacheBytes: 4 * 1024 * 1024 * 1024, retentionDays: 365, concurrency: 8, maxCachedFiles: 65536 };
  for (const [key, max] of Object.entries(inboundMaxima)) {
    const v = inbound[key as keyof InboundConfig];
    if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new Error(`inbound.${key} must be a whole number from 1 to ${max}`);
  }
  if (inbound.maxFileBytes > inbound.maxTotalBytes || inbound.maxTotalBytes > inbound.cacheBytes) {
    throw new Error('Inbound limits must satisfy maxFileBytes <= maxTotalBytes <= cacheBytes');
  }
  const triageRoots = factory?.repositories.flatMap(repo => repo.triageCheckout ? [repo.triageCheckout.repository] : []) ?? [];
  if (triageRoots.length && !swarm) throw Error('Factory issue triage requires a configured swarm worker.');
  if (factory && swarm) {
    const roots=await Promise.all([swarm.repository,swarm.workspaceRoot,...triageRoots].map(p=>resolvedDirectory(resolve(p))));
    for(const repo of factory.repositories) {
      for (const file of [repo.webhookSecretFile, ...(repo.replyApp ? [repo.replyApp.privateKeyFile] : []),
        ...(swarm.pullRequests ? [swarm.pullRequests.privateKeyFile] : [])]) {
        const secretPath = await resolvedDirectory(resolve(file));
        if(roots.some(root=>{const rel=relative(root,secretPath);return rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);}))
          throw Error('Keep Factory webhook secrets and signing keys outside the registered repository and worker checkouts.');
      }
    }
  }
  return { harnesses, guildId: value.guildId, channelId: value.channelId, boardForumId: value.boardForumId, factory, boardNotes:value.boardNotes, boardSpaces:value.boardSpaces, boardLinearSources:linearSources(value.boardLinearSources), boardLinearWebhookPort:value.boardLinearWebhookPort, boardRequireEnrollmentInvite:value.boardRequireEnrollmentInvite, boardDirectMessages:value.boardDirectMessages, boardOperatorUserIds:value.boardOperatorUserIds, swarm, allowedUserIds: value.allowedUserIds,
    approverUserIds: value.approverUserIds, autoDiscover: value.autoDiscover ?? true,
    projectRoots: projectRoots.map((p: string) => resolve(p)), socketPath, stateDir, artifacts, inbound };
}
