import { checked } from './validation.js';
import { z } from 'zod';
import { sha256Json } from './digest.js';
import { linearSources, type LinearSource } from './board-linear.js';
import { factoryConfig, type FactoryConfig } from './factory-config.js';
import { configPath, defaultStateDirectory } from './install.js';
import { readHarnessConfig, type HarnessConfig } from './harness-config.js';
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const absolute = z.string().refine(isAbsolute);
const paths = z.array(absolute);
const snowflake = z.string().regex(/^\d{17,20}$/);
const contributors = z.array(snowflake).min(1);
const fields = z.looseObject({});

function limit(initial: number, max: number) {
  const error = 'must be a whole number from 1 to ' + max;
  return z.int({ error }).min(1, error).max(max, error).default(initial);
}
const MiB = 1024 * 1024;
const maxFiles = limit(4, 8), retentionDays = limit(7, 365);
const artifactSettings = z.object({
  enabled: z.boolean({ error: 'must be a boolean' }).default(true), roots: paths.default([]), maxFiles,
  maxFileBytes: limit(8 * MiB, 20 * MiB), maxTotalBytes: limit(16 * MiB, 20 * MiB), cacheBytes: limit(128 * MiB, 1024 * MiB), retentionDays
});
const inboundSettings = z.object({
  maxFiles, maxFileBytes: limit(32 * MiB, 128 * MiB), maxTotalBytes: limit(64 * MiB, 256 * MiB),
  cacheBytes: limit(512 * MiB, 4096 * MiB), retentionDays, concurrency: limit(2, 8), maxCachedFiles: limit(4096, 65536)
});
export type ArtifactConfig = z.output<typeof artifactSettings>;
export type InboundConfig = z.output<typeof inboundSettings>;
export const defaultArtifacts = artifactSettings.parse({});
export const defaultInbound = inboundSettings.parse({});

function mediaSettings<T extends { maxFileBytes: number; maxTotalBytes: number; cacheBytes: number }>(
  name: 'artifacts' | 'inbound', schema: z.ZodType<T>, raw: unknown
): T {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) {
    const issue = result.error.issues[0]!, key = issue.path[0];
    if (key === undefined) throw Error(name + ' must be an object');
    if (key === 'roots') throw Error('artifacts.roots must contain absolute paths');
    throw Error(name + '.' + String(key) + ' ' + issue.message);
  }
  const settings = result.data;
  if (settings.maxFileBytes > settings.maxTotalBytes || settings.maxTotalBytes > settings.cacheBytes)
    throw Error((name === 'inbound' ? 'Inbound' : 'Artifact') + ' limits must satisfy maxFileBytes <= maxTotalBytes <= cacheBytes');
  return settings;
}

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
const positive = z.int().positive();
const branch = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/).refine(name => {
  const parts = name.split('/');
  return !name.includes('..') && !name.endsWith('.') && !['diswarm', 'discordex'].includes(parts[0]!)
    && parts.every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
});
const pullRequestSettings = z.object({
  repository: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/).refine(name => !/\/\.{1,2}$/.test(name)),
  repositoryId: positive, baseBranch: branch, appId: positive, installationId: positive, botUserId: positive, privateKeyFile: absolute
});
export type PullRequestConfig = z.output<typeof pullRequestSettings>;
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
function containsPath(root: string, path: string) {
  const part = relative(resolve(root), resolve(path));
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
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
  const raw: unknown = await Bun.file(path).json();
  const value = checked(fields, raw, `guildId must be a Discord ID string in ${path}`);
  const guildId = checked(snowflake, value.guildId, `guildId must be a Discord ID string in ${path}`);
  const channelId = checked(snowflake, value.channelId, `channelId must be a Discord ID string in ${path}`);
  const flag = (name: keyof Config, needsForum?: string) => {
    const enabled = checked(z.boolean().optional(), value[name], name + ' must be a boolean');
    if (enabled && needsForum && !value.boardForumId) throw Error(needsForum + ' require boardForumId');
    return enabled;
  };
  const boardDirectMessages = flag('boardDirectMessages', 'Board direct messages');
  const boardRequireEnrollmentInvite = flag('boardRequireEnrollmentInvite', 'Enrollment invitations');
  const boardLinearWebhookPort = checked(z.int().min(0).max(65535).optional(), value.boardLinearWebhookPort,
    'Use a valid loopback TCP port for boardLinearWebhookPort.');
  const boardSpaces = flag('boardSpaces', 'Named Boards'), boardNotes = flag('boardNotes');
  const boardForumId = checked(snowflake.refine(id => id !== channelId).optional(), value.boardForumId,
    'boardForumId must be a separate Discord forum channel ID');
  const users = (name: 'allowedUserIds' | 'approverUserIds') => checked(contributors, value[name], name + ' must contain at least one Discord user ID');
  const allowedUserIds = users('allowedUserIds'), approverUserIds = users('approverUserIds');
  const permitted = (ids: string[]) => ids.every(id => allowedUserIds.includes(id));
  const boardOperatorUserIds = checked(z.array(snowflake).refine(ids => !!boardForumId && permitted(ids)).optional(),
    value.boardOperatorUserIds, 'boardOperatorUserIds requires a boardForumId and permitted contributor IDs');
  const factory = factoryConfig(value.factory, boardForumId, boardOperatorUserIds);
  if (!permitted(approverUserIds)) throw Error('Every approver must also appear in allowedUserIds');
  const rawSwarm = fields.safeParse(value.swarm).data;
  const swarmNeedsCodex = !!value.swarm && !(rawSwarm?.implementerProvider === 'claude' && rawSwarm.reviewProvider === 'claude');
  const harnesses = readHarnessConfig(value.harnesses, allowedUserIds, swarmNeedsCodex);
  const projectRoots = checked(paths, value.projectRoots ?? [], 'projectRoots must be an array of absolute paths (empty means all projects)');
  const autoDiscover = flag('autoDiscover') ?? true;
  let swarm: SwarmConfig | undefined;
  if (value.swarm !== undefined) {
    const launchError = 'swarm requires a board forum and configured launcher user IDs';
    if (!boardForumId || !rawSwarm) throw Error(launchError);
    const launcherUserIds = checked(contributors.refine(permitted), rawSwarm.launcherUserIds, launchError);
    const roots = checked(z.object({ repository: absolute, workspaceRoot: absolute }), rawSwarm,
      'swarm.repository and swarm.workspaceRoot must be absolute paths');
    if (projectRoots.length && !projectRoots.some(root => containsPath(root, roots.workspaceRoot)))
      throw Error('swarm.workspaceRoot must be in projectRoots');
    const revision = checked(z.object({
      revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), permissionProfile: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional()
    }), rawSwarm, 'swarm requires a full Git commit ID and a valid permissionProfile when supplied');
    const publication = checked(z.object({ pullRequests: pullRequestSettings.loose().optional() }), rawSwarm,
      'Configure a GitHub repository and numeric identity, base branch, App and installation IDs, bot user ID and absolute private key path.');
    if (publication.pullRequests) {
      const key = resolve(publication.pullRequests.privateKeyFile);
      const directories = await Promise.all([roots.repository, roots.workspaceRoot].map(root => resolvedDirectory(resolve(root))));
      if (directories.some(root => containsPath(root, key)))
        throw Error('Keep the GitHub App signing key outside the registered repository and worker checkouts.');
    }
    const provider = (key: 'reviewProvider' | 'implementerProvider') =>
      checked(z.literal('claude').refine(() => !!harnesses?.claudeSdk).optional(), rawSwarm[key],
        `swarm.${key} "claude" requires harnesses.claudeSdk, which supplies the Claude Code executable and sign-in.`);
    const reviewProvider = provider('reviewProvider'), implementerProvider = provider('implementerProvider');
    let codexExecutable: string | undefined;
    if (rawSwarm.codexExecutable !== undefined) {
      if (revision.permissionProfile) throw Error('Configure the Codex executable in the selected permissionProfile');
      codexExecutable = await realpath(checked(absolute, rawSwarm.codexExecutable, 'swarm.codexExecutable must be an absolute executable file path'));
      if (/[*?\[\]{}\\]/.test(codexExecutable) || !(await stat(codexExecutable)).isFile())
        throw Error('swarm.codexExecutable must name a single regular executable file');
      await access(codexExecutable, constants.X_OK);
    }
    const limits = checked(z.object({ maxWorkers: positive, timeoutMinutes: positive.max(Math.floor(0x7fffffff / 60000)) }),
      rawSwarm, 'Supply positive swarm.maxWorkers and timeoutMinutes within the timer range');
    swarm = { ...rawSwarm, launcherUserIds, ...roots, ...revision, ...publication, ...limits,
      ...(reviewProvider && { reviewProvider }), ...(implementerProvider && { implementerProvider }), ...(codexExecutable && { codexExecutable }) };
  }
  const socketPath = checked(absolute, value.socketPath ?? defaultSocket(), 'socketPath must be absolute');
  const stateDir = checked(absolute, value.stateDir ?? defaultStateDirectory(), 'stateDir must be absolute');
  const artifacts = mediaSettings('artifacts', artifactSettings.loose(), value.artifacts);
  const inbound = mediaSettings('inbound', inboundSettings.loose(), value.inbound);
  const triageRoots = factory?.repositories.flatMap(repo => repo.triageCheckout ? [repo.triageCheckout.repository] : []) ?? [];
  if (triageRoots.length && !swarm) throw Error('Factory issue triage requires a configured swarm worker.');
  if (factory && swarm) {
    const roots=await Promise.all([swarm.repository,swarm.workspaceRoot,...triageRoots].map(p=>resolvedDirectory(resolve(p))));
    for(const repo of factory.repositories) {
      for (const file of [repo.webhookSecretFile, ...(repo.replyApp ? [repo.replyApp.privateKeyFile] : []),
        ...(swarm.pullRequests ? [swarm.pullRequests.privateKeyFile] : [])]) {
        const secretPath = await resolvedDirectory(resolve(file));
        if(roots.some(root => containsPath(root, secretPath)))
          throw Error('Keep Factory webhook secrets and signing keys outside the registered repository and worker checkouts.');
      }
    }
  }
  return { harnesses, guildId, channelId, boardForumId, factory, boardNotes, boardSpaces, boardLinearWebhookPort,
    boardLinearSources: linearSources(value.boardLinearSources), boardRequireEnrollmentInvite, boardDirectMessages,
    boardOperatorUserIds, swarm, allowedUserIds, approverUserIds, autoDiscover,
    projectRoots: projectRoots.map(path => resolve(path)), socketPath, stateDir, artifacts, inbound };
}
