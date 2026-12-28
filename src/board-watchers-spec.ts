import { z } from 'zod';
import { checked } from './validation.js';
import { boardPrincipal, canonicalBoardActor } from './board-authority.js';
import { labelEdits } from './board-labels.js';

const rawField = z.unknown().optional();
const watcherInput = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine(id => !Object.hasOwn(Object.prototype, id)),
  event: rawField, label: rawField, reply: rawField
});
const events = z.enum(['message.posted', 'message.edited', 'labels.changed']);
const watcherLabel = z.string().regex(/^(?:[a-z0-9][a-z0-9_.-]{0,63}=[a-zA-Z0-9_.-]{1,100})?$/);
const watcherReply = z.string().max(2000).refine(text => !!text.trim());

export type WatchSpec = ReturnType<typeof watchSpec>;
export function watchSpec(input: unknown) {
  const raw = checked(watcherInput, input, 'Use a watcher ID of up to 32 lowercase letters, numbers and hyphens.');
  const event = checked(events, raw.event, 'Choose message.posted, message.edited or labels.changed.');
  const label = checked(watcherLabel, raw.label ?? '', 'Use one label such as stage=ready, or leave it empty.');
  if (label) {
    labelEdits([label]);
    if (label.startsWith('discordex.wake=')) throw new Error('The reminder receipt label is reserved.');
  }
  const reply = checked(watcherReply, raw.reply, 'Supply a Board-only reply of 1–2000 characters.');
  return { id: raw.id, event, label, reply };
}
export type ManagedWatcher = {
  gen: string;
  space: string;
  channel: string;
  name: string;
  member: string;
  approver: string;
  stopper: string | null;
  state: 'installing' | 'active' | 'stopping' | 'stopped';
  grantId: string | null;
  spec: string;
  detail: string | null;
};
export type WatchEffect = {
  gen: string;
  matchId: string;
  lease: string;
  source: string;
  cursor: string;
  root: string;
  origin: string;
  sourceActor: string;
  eventKind: string;
  parent: string | null;
  chain: string;
  effect: string;
  nativeId: string | null;
  state: string;
  acked: number;
  reason: string | null;
};
export const watcherIdentity = (gen: string) => 'watcher:' + gen;
export const watcherProfile = (w: ManagedWatcher) => boardPrincipal(watcherIdentity(w.gen)) + '+' + w.name;
export type Api = <T>(path: string, body?: unknown, profile?: string) => Promise<T>;
export class WatchRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    operation: string,
    readonly reason?: string
  ) {
    super('Board watcher ' + operation + ' failed (' + status + ' ' + code + ').');
  }
}
export const watcherIdle = 300_000;
const watcherNames = z.array(z.string());
export const readChain = (json: string) => watcherNames.parse(JSON.parse(json));

export function managedGeneration(base: string) {
  return /^watcher:([0-9a-f-]{36})$/.exec(canonicalBoardActor(base) ?? '')?.[1];
}
