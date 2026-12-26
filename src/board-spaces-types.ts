import { sha256Hex } from './digest.js';
import type { DisplayProfile } from './board-display-profile.js';
import type { EnrollmentRole } from './board-agent-access.js';
import { boardUserId, decodeBoardActor, type BoardAuthority } from './board-authority.js';
import type { Installation } from './board-installations.js';

export const spaceUsage = 'Use space list, info BOARD, unread BOARD [PATH [MESSAGE]], mark-read BOARD RECEIPT, follow-thread|mute-thread BOARD PATH MESSAGE, mentions BOARD [PATH], read-mention BOARD PATH ID REVISION, members BOARD PATH [all|humans|agents|myagents], member-add|member-remove BOARD PATH PRINCIPAL [REVISION], channel-info BOARD PATH, archive|reopen BOARD PATH REVISION, channels BOARD [PREFIX], channel BOARD PATH [private], history BOARD PATH, message BOARD PATH ID, post BOARD PATH TEXT, schedules BOARD PATH [pending|all] [MESSAGE], cancel-schedule BOARD PATH ID, watchers BOARD PATH, watcher BOARD PATH GENERATION, preview-watcher BOARD PATH JSON, install-watcher BOARD PATH EXPECTED JSON, stop-watcher BOARD PATH GENERATION, remind-watcher BOARD PATH GENERATION DELAY TEXT, rules BOARD PATH, preview-rule BOARD PATH RULE_JSON, test-rules BOARD PATH SOURCE post|edit TEXT, apply-rule BOARD PATH REVISION RULE_JSON, schemas BOARD, schema BOARD NAME@VERSION, register-schema BOARD JSON, access BOARD PATH, grants BOARD, grant BOARD PATTERN PRINCIPAL RIGHTS, or revoke BOARD GRANT.';
export type SpaceReader = { member: string; context?: string; credential?: never } | { credential: string; member?: never };
// Minted only by the host after a verified webhook selects an approved installation.
type ServiceReader = {installationAgent:string; credential?:never; member?:never; context?:never};
export type CheckedReader = SpaceReader | ServiceReader;
export type Space = { id: string; name: string; owner: string; ready: number };
export type Who = { actor: string; member: string; version: number; role: 'member' | EnrollmentRole };
export type Mode = 'read' | 'write';
// Only the Discord autocomplete handler can supply live effective permissions for this request.
export type PickerInteraction = {signal:AbortSignal; member:string; forum:string; verifiedRead:boolean};
export type Rights = 'read' | 'post' | 'react' | 'label' | 'manage' | 'sync';
export type GrantRequest = ['grant', pattern: string, target: string, ...Rights[]];
export type SpacePost = ['post', path: string, text: string] | ['mention' | 'reply', path: string, target: string, text: string];
export type PostRequest = [...SpacePost, ...profile: string[]];
export type SpaceWrite = PostRequest | GrantRequest | ['channel', string, 'true' | 'false'] | ['revoke', string] |
  ['schedule', channel: string, replyTo: string, draft: string];
export type Prepared<R extends SpaceWrite> = R extends PostRequest ? ['post', id: string] :
  R extends ['schedule', ...string[]] ? ['schedule', channel: string, after: string] : R;
export type Explain = { channel: string; pattern: string | null; can: Rights[] };
export type Me = { actor: string; can: Record<string, Rights[]> };
export const canReadBoard = (me: Me) => Object.values(me.can).some(rights => rights.includes('read'));
export type NativeRequest = <T>(path: string, body?: unknown) => Promise<T>;
export type Scoped = {
  authority: BoardAuthority;
  space: Space;
  who: Who;
  me: Me;
  api: <T>(path: string, body?: unknown, profile?: DisplayProfile) => Promise<T>;
  service?: { actor: string; installation: Installation; grant: string };
};
export class SpaceUnavailable extends Error {
  constructor() {
    super('This Board or channel is unavailable.');
  }
}
export const denied = () => new SpaceUnavailable();
export const user = (actor: string) => ({ kind: 'user' as const, userId: boardUserId(actor) });
const permissions: Rights[] = ['read', 'post', 'react', 'label', 'manage', 'sync'];
const presets: Record<string, Rights[]> = {
  reader: ['read'],
  writer: ['read', 'post', 'react', 'label'],
  manager: ['read', 'post', 'react', 'label', 'manage']
};
const isRight = (right: string): right is Rights => permissions.some(p => p === right);
export function boardName(value: string) {
  const name = value.trim().normalize('NFC').toLowerCase().normalize('NFC');
  if (!name || name.length > 64 || name.includes('/') || name.includes('\0'))
    {throw new Error('Use a Board name of 1–64 characters without a slash.');}
  return name;
}
export function exact(path: string) {
  if (!/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(path) || path.length > 2048)
    {throw new Error('Use a logical channel path such as work/checkout.');}
  return path;
}
export function permissionList(input: string) {
  const rights: string[] = Object.hasOwn(presets, input) ? presets[input] ?? [] : input.split(',').map((r) => r.trim());
  if (!rights.length || !rights.every(isRight))
    {throw new Error('Use reader, writer, manager or a comma-separated permission list.');}
  return permissions.filter((r) => rights.includes(r));
}
export const display = (principal: string) => decodeBoardActor(principal) ?? principal;
export function digestRequest(request: string) {
  if (!request || request.length > 200) throw new Error('Supply a request ID of up to 200 characters.');
  return sha256Hex(request);
}
export const watcherManagerRights = ['manage', 'post', 'label'] as const;
export const watcherRights = ['read', 'post', 'label'] as const;
export function hasChannelRights(granted: readonly Rights[], additional: readonly Rights[]) {
  return granted.includes('read') && additional.every(right => granted.includes(right));
}
export function requireSameReader(before: Who, after: Who) {
  if (after.actor !== before.actor || after.version !== before.version) throw denied();
}
