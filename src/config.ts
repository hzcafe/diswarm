import { checked } from './validation.js';
import { z } from 'zod';
import { sha256Json } from './digest.js';
import { configPath, defaultStateDirectory } from './install.js';
import { readHarnessConfig, type HarnessConfig } from './harness-config.js';
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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
const maxFiles = limit(4, 8); const retentionDays = limit(7, 365);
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
    const issue = result.error.issues.at(0); const key = issue?.path[0];
    if (!issue || key === undefined) throw new Error(name + ' must be an object');
    if (key === 'roots') throw new Error('artifacts.roots must contain absolute paths');
    throw new Error(name + '.' + String(key) + ' ' + issue.message);
  }
  const settings = result.data;
  if (settings.maxFileBytes > settings.maxTotalBytes || settings.maxTotalBytes > settings.cacheBytes)
    {throw new Error((name === 'inbound' ? 'Inbound' : 'Artifact') + ' limits must satisfy maxFileBytes <= maxTotalBytes <= cacheBytes');}
  return settings;
}

export interface SwarmConfig {
  launcherUserIds: string[];
  repository: string;
  revision: string;
  workspaceRoot: string;
  permissionProfile?: string;
  codexExecutable?: string;
  /** Run read-only Review run workers on Claude Code through the Agent SDK. Without it they run on Codex. */
  reviewProvider?: 'claude';
  /** Run writable workers (implementers, independent reviewers and planners) on Claude Code. Without it they run on Codex. */
  implementerProvider?: 'claude';
  maxWorkers: number;
  timeoutMinutes: number;
}
const positive = z.int().positive();
function containsPath(root: string, path: string) {
  const part = relative(resolve(root), resolve(path));
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}
export function swarmForLauncher(config: Pick<Config, 'swarm' | 'allowedUserIds'>, member: string) {
  const swarm = config.swarm;
  return swarm?.launcherUserIds.includes(member) && config.allowedUserIds.includes(member) ? swarm : undefined;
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
  /** The forum whose posts carry linked sessions. It may be the board forum. */
  sessionForumId: string;
  /** A linked Claude Code SDK session, such as `claude-sdk/<id>`. New topics in the board forum are forked from it and answered there. */
  pickupSession?: string;
  boardForumId?: string;
  forumPlanPublishers?: string[];
  forumQuestionOwners?: Record<string, string>;
  boardNotes?: boolean;
  boardSpaces?: boolean;
  boardRequireEnrollmentInvite?: boolean;
  boardDirectMessages?: boolean;
  boardFileQuotaBytes?: number;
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
type Fields = z.output<typeof fields>;

function flag(value: Fields, name: keyof Config, needsForum?: string) {
  const enabled = checked(z.boolean().optional(), value[name], name + ' must be a boolean');
  if (enabled && needsForum && !value.boardForumId) throw new Error(needsForum + ' require boardForumId');
  return enabled;
}

function readChannels(value: Fields, path: string) {
  const guildId = checked(snowflake, value.guildId, `guildId must be a Discord ID string in ${path}`);
  const channelId = checked(snowflake, value.channelId, `channelId must be a Discord ID string in ${path}`);
  const boardDirectMessages = flag(value, 'boardDirectMessages', 'Board direct messages');
  const boardRequireEnrollmentInvite = flag(value, 'boardRequireEnrollmentInvite', 'Enrollment invitations');
  const boardSpaces = flag(value, 'boardSpaces', 'Named Boards'); const boardNotes = flag(value, 'boardNotes');
  const boardForumId = checked(snowflake.refine(id => id !== channelId).optional(), value.boardForumId,
    'boardForumId must be a separate Discord forum channel ID');
  const sessionForumId = checked(snowflake, value.sessionForumId,
    'sessionForumId must name the Discord forum whose posts carry linked sessions. It may be the board forum.');
  return { guildId, channelId, sessionForumId, boardForumId, boardNotes, boardSpaces, boardRequireEnrollmentInvite, boardDirectMessages };
}

function readPeople(value: Fields, boardForumId: string | undefined) {
  const users = (name: 'allowedUserIds' | 'approverUserIds') => checked(contributors, value[name], name + ' must contain at least one Discord user ID');
  const allowedUserIds = users('allowedUserIds'); const approverUserIds = users('approverUserIds');
  const permitted = (ids: string[]) => ids.every(id => allowedUserIds.includes(id));
  const forumQuestionOwners = checked(z.record(snowflake, snowflake).refine(owners => !!boardForumId &&
    Object.entries(owners).every(([bot, member]) => !allowedUserIds.includes(bot) && allowedUserIds.includes(member))).optional(),
    value.forumQuestionOwners, 'forumQuestionOwners requires boardForumId and publisher bot IDs mapped to allowed contributors');
  const forumPlanPublishers = checked(z.array(snowflake).refine(ids => ids.every(id => forumQuestionOwners?.[id])).optional(),
    value.forumPlanPublishers, 'forumPlanPublishers requires publisher bot IDs listed in forumQuestionOwners');
  const boardOperatorUserIds = checked(z.array(snowflake).refine(ids => !!boardForumId && permitted(ids)).optional(),
    value.boardOperatorUserIds, 'boardOperatorUserIds requires a boardForumId and permitted contributor IDs');
  if (!permitted(approverUserIds)) throw new Error('Every approver must also appear in allowedUserIds');
  return { allowedUserIds, approverUserIds, forumQuestionOwners, forumPlanPublishers, boardOperatorUserIds };
}

async function readCodexExecutable(raw: unknown, permissionProfile: string | undefined) {
  if (raw === undefined) return undefined;
  if (permissionProfile) throw new Error('Configure the Codex executable in the selected permissionProfile');
  const codexExecutable = await realpath(checked(absolute, raw, 'swarm.codexExecutable must be an absolute executable file path'));
  if (/[*?[\]{}\\]/.test(codexExecutable) || !(await stat(codexExecutable)).isFile())
    {throw new Error('swarm.codexExecutable must name a single regular executable file');}
  await access(codexExecutable, constants.X_OK);
  return codexExecutable;
}

interface SwarmContext {
  rawSwarm: Fields | undefined;
  boardForumId: string | undefined;
  allowedUserIds: string[];
  projectRoots: string[];
  harnesses: HarnessConfig | undefined;
}

async function readSwarm({ rawSwarm, boardForumId, allowedUserIds, projectRoots, harnesses }: SwarmContext): Promise<SwarmConfig> {
  const launchError = 'swarm requires a board forum and configured launcher user IDs';
  if (!boardForumId || !rawSwarm) throw new Error(launchError);
  const launcherUserIds = checked(contributors.refine(ids => ids.every(id => allowedUserIds.includes(id))), rawSwarm.launcherUserIds, launchError);
  const roots = checked(z.object({ repository: absolute, workspaceRoot: absolute }), rawSwarm,
    'swarm.repository and swarm.workspaceRoot must be absolute paths');
  if (projectRoots.length && !projectRoots.some(root => containsPath(root, roots.workspaceRoot)))
    {throw new Error('swarm.workspaceRoot must be in projectRoots');}
  const revision = checked(z.object({
    revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), permissionProfile: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional()
  }), rawSwarm, 'swarm requires a full Git commit ID and a valid permissionProfile when supplied');
  const provider = (key: 'reviewProvider' | 'implementerProvider') =>
    checked(z.literal('claude').refine(() => !!harnesses?.claudeSdk).optional(), rawSwarm[key],
      `swarm.${key} "claude" requires harnesses.claudeSdk, which supplies the Claude Code executable and sign-in.`);
  const reviewProvider = provider('reviewProvider'); const implementerProvider = provider('implementerProvider');
  const codexExecutable = await readCodexExecutable(rawSwarm.codexExecutable, revision.permissionProfile);
  const limits = checked(z.object({ maxWorkers: positive, timeoutMinutes: positive.max(Math.floor(0x7fffffff / 60000)) }),
    rawSwarm, 'Supply positive swarm.maxWorkers and timeoutMinutes within the timer range');
  return { ...rawSwarm, launcherUserIds, ...roots, ...revision, ...limits,
    ...(reviewProvider && { reviewProvider }), ...(implementerProvider && { implementerProvider }), ...(codexExecutable && { codexExecutable }) };
}

function readStorage(value: Fields, forums: { boardForumId: string | undefined; sessionForumId: string }) {
  const { boardForumId, sessionForumId } = forums;
  const socketPath = checked(absolute, value.socketPath ?? defaultSocket(), 'socketPath must be absolute');
  const stateDir = checked(absolute, value.stateDir ?? defaultStateDirectory(), 'stateDir must be absolute');
  const artifacts = mediaSettings('artifacts', artifactSettings.loose(), value.artifacts);
  const boardFileQuotaBytes = checked(z.int().positive().max(1024 * MiB).optional(), value.boardFileQuotaBytes,
    'boardFileQuotaBytes must be a positive integer up to 1 GiB');
  if (boardFileQuotaBytes && (!boardForumId || !artifacts.enabled))
    {throw new Error('Board files require boardForumId and enabled artifacts');}
  const inbound = mediaSettings('inbound', inboundSettings.loose(), value.inbound);
  const pickupSession = checked(z.string().regex(/^claude-sdk\/[0-9a-f-]{36}$/).optional(), value.pickupSession,
    'pickupSession must be a linked Claude Code session key, claude-sdk/<session-id>.');
  if (pickupSession && (!boardForumId || boardForumId !== sessionForumId))
    {throw new Error('pickupSession needs boardForumId, and sessionForumId set to the same forum.');}
  return { socketPath, stateDir, artifacts, boardFileQuotaBytes, inbound, pickupSession };
}

export async function readConfig(path = configPath()): Promise<Config> {
  const raw: unknown = await Bun.file(path).json();
  const value = checked(fields, raw, `guildId must be a Discord ID string in ${path}`);
  const channels = readChannels(value, path);
  const { boardForumId } = channels;
  const people = readPeople(value, boardForumId);
  const rawSwarm = fields.safeParse(value.swarm).data;
  const swarmNeedsCodex = !!value.swarm && !(rawSwarm?.implementerProvider === 'claude' && rawSwarm.reviewProvider === 'claude');
  const harnesses = readHarnessConfig(value.harnesses, people.allowedUserIds, swarmNeedsCodex);
  const projectRoots = checked(paths, value.projectRoots ?? [], 'projectRoots must be an array of absolute paths (empty means all projects)');
  const autoDiscover = flag(value, 'autoDiscover') ?? true;
  const swarm = value.swarm === undefined ? undefined
    : await readSwarm({ rawSwarm, boardForumId, allowedUserIds: people.allowedUserIds, projectRoots, harnesses });
  const storage = readStorage(value, channels);
  return { harnesses, ...channels, ...people, swarm, autoDiscover,
    projectRoots: projectRoots.map(root => resolve(root)), ...storage };
}
