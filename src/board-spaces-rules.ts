import type { MessageView, ScheduleView, SchemaView } from '@vercel/board';
import type { ScheduleDraft } from './board-schedule-form.js';
import { evaluateRules, postingRule, ruleSource } from './board-posting-rules.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, useChannel } from './board-spaces-access.js';
import { mutation } from './board-spaces-mutation.js';
import { denied, digestRequest, type Scoped, type SpaceReader } from './board-spaces-types.js';
import { exactMessage, recoverSchedule, scheduleList } from './board-spaces-native.js';

export type ChannelArgs = { reader: SpaceReader; name: string; path: string };
export type PreviewRuleArgs = ChannelArgs & { input: unknown };
export type TestRulesArgs = ChannelArgs & { source: string; kind: string; text: string; proposed?: unknown; expected?: number };
export type ApplyRuleArgs = ChannelArgs & { version: number; input: unknown; request: string };
export type SchedulesArgs = { reader: SpaceReader; name: string; path: string; re?: string; all?: boolean };
export type ScheduleArgs = { reader: SpaceReader; name: string; path: string; re: string | undefined; draft: ScheduleDraft; request: string };
export type CancelScheduleArgs = { reader: SpaceReader; name: string; path: string; id: string };

export function rules(core: SpaceCore, { reader, name, path }: ChannelArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['manage'] }, async (scope) => {
    return {
      ...core.postingRules.current(scope.space.id, path),
      history: core.postingRules.history(scope.space.id, path)
    };
  });
}
export function previewRule(core: SpaceCore, { reader, name, path, input }: PreviewRuleArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['manage'] }, async (scope) => {
    const change = postingRule(input);
    const preview = core.postingRules.preview(scope.space.id, path, change);
    const source = change.action === 'remove' || change.source === 'all' ? 'api' : change.source;
    const page = await scope.api<{ messages: MessageView[] }>(
      '/messages?' + new URLSearchParams({ channel: path, limit: '20' })
    );
    const samples = page.messages
      .filter((m) => !m.deleted && m.channel === path)
      .map((m) => {
        const result = evaluateRules(preview.rules, source, { kind: 'post', text: m.text, hasFiles: m.attachments.length > 0 });
        return {
          id: m.id,
          matched: result.matched,
          rejected: !!result.rejection,
          normalized: result.text !== m.text,
          labels: result.labels
        };
      });
    return { ...preview, source, samples };
  });
}
export function testRules(core: SpaceCore, { reader, name, path, source, kind, text, proposed, expected }: TestRulesArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['manage'] }, async (scope) => {
    if ((kind !== 'post' && kind !== 'edit') || !text.trim() || text.length > 4000)
      {throw new Error('Supply post or edit and 1–4000 characters.');}
    const current =
      proposed === undefined
        ? core.postingRules.current(scope.space.id, path)
        : core.postingRules.preview(scope.space.id, path, postingRule(proposed));
    if (expected !== undefined && current.version !== expected)
      {throw new Error('The posting rules changed. Open a fresh preview.');}
    return evaluateRules(current.rules, ruleSource(source), { kind, text });
  });
}
export function applyRule(core: SpaceCore, { reader, name, path, version, input, request }: ApplyRuleArgs) {
  return useChannel(core, { reader, name, path, mode: 'write', rights: ['manage'] }, async (scope) => {
    await core.check(reader, 'write');
    return core.postingRules.apply({
      space: scope.space.id,
      channel: path,
      actor: scope.who.actor,
      request: digestRequest(request),
      version,
      change: postingRule(input)
    });
  });
}
export function schedules(core: SpaceCore, { reader, name, path: channel, re, all = false }: SchedulesArgs) {
  return useChannel(core, { reader, name, path: channel, mode: 'read', rights: [] }, async ({ api }) => {
    return scheduleList(api, channel, re, all);
  });
}
async function createSchedule(core: SpaceCore, scope: Scoped, { channel, re, draft }: { channel: string; re?: string; draft: ScheduleDraft }, prepare: (after: string) => void) {
  core.archives.requireOpen(scope.space.id,channel);
  if (Date.parse(draft.at) <= Date.now())
    {throw new Error('The previewed first send has passed. Choose a new time.');}
  const before = await scheduleList(scope.api, channel, undefined, true);
  prepare(before.at(-1)?.id.slice(1) ?? '0');
  const { schedule: created } = await scope.api<{ schedule: ScheduleView }>('/schedules', {
    ...draft,
    ...(re ? { re } : { channel })
  });
  return { id: created.id };
}
export function schedule(core: SpaceCore, { reader, name, path: channel, re, draft, request }: ScheduleArgs) {
  return useChannel(core, { reader, name, path: channel, mode: 'write', rights: ['post'] }, async (scope) => {
    if (re) await exactMessage(scope.api, channel, re);
    const args: ['schedule', string, string, string] = ['schedule', channel, re ?? '', JSON.stringify(draft)];
    return mutation(core, scope, { request, args }, async (saved, prepare) => {
      if (saved) {
        const prior = await recoverSchedule(scope.api, scope.who.actor, channel, saved[2]);
        if (prior) return prior;
      }
      return createSchedule(core, scope, { channel, re, draft }, (after) => prepare(['schedule', channel, after]));
    });
  });
}
export function cancelSchedule(core: SpaceCore, { reader, name, path: channel, id }: CancelScheduleArgs) {
  return useChannel(core, { reader, name, path: channel, mode: 'write', rights: [] }, async ({ api }) => {
    if (!(await scheduleList(api, channel, undefined, true)).some((s) => s.id === id)) throw denied();
    return api<{ schedule: ScheduleView; canceled: boolean }>('/schedules/' + encodeURIComponent(id) + '/cancel', {});
  });
}
export function schemas(core: SpaceCore, reader: SpaceReader, name: string) {
  return use(core, { reader, name, mode: 'read' }, ({ api }) => api<{ schemas: SchemaView[] }>('/schemas'));
}
export function schema(core: SpaceCore, reader: SpaceReader, name: string, id: string) {
  return use(core, { reader, name, mode: 'read' }, ({ api }) =>
    api<{ schema: SchemaView }>('/schemas/' + encodeURIComponent(id))
  );
}
export function registerSchema(core: SpaceCore, reader: SpaceReader, name: string, definition: unknown) {
  // Native schema versions are immutable. An identical retry reads the same schema; a conflict is rejected.
  return use(core, { reader, name, mode: 'write' }, ({ api }) =>
    api<{ schema: SchemaView; created: boolean }>('/schemas', definition)
  );
}
