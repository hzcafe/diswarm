import { z } from 'zod';
import { checked, commandRoute } from './validation.js';
import type { BoardService } from './board-service.js';
import type { BoardSpaces } from './board-spaces.js';
import { denied, spaceUsage, type SpacePost, type SpaceReader } from './board-spaces-types.js';

export type CommandArgs = { reader: SpaceReader; words: string[]; request: string; cursor?: unknown; signal?: AbortSignal };
type CommandContext = { spaces: BoardSpaces; reader: SpaceReader; request: string; cursor?: string };
const parseRoute = commandRoute<CommandContext>(spaceUsage);
function spaceCommand(observer: boolean) {
  return <A extends unknown[], R>(schema: z.ZodType<A>, handle: (ctx: CommandContext, args: A) => R, usage?: string) =>
    ({ observer, run: parseRoute(schema, handle, usage) });
}
const inspect = spaceCommand(true); const worker = spaceCommand(false);
const text = z.string(); const word = text.min(1); const scope = [word, word] as const;
const profileTarget = z.tuple([text, text]);
const boardArgs = z.tuple([word]); const channelArgs = z.tuple(scope); const prefix = z.tuple([word, text.optional()]);
const one = z.tuple([...scope, text]); const two = z.tuple([...scope, text, text]); const three = z.tuple([...scope, text, text, text]);
const revision = text.regex(/^\d+$/).transform(Number); const keepDocument = z.literal('keep-target-doc').optional();
const json = (raw: string): unknown => JSON.parse(raw);
function threadSubscription(follow: boolean) {
  return worker(z.tuple([...scope, word]), ({ spaces, reader }, [name, path, message]) => spaces.followThread({ reader, name, path, message, follow }));
}
function changeMember(add: boolean) {
  return worker(z.tuple([...scope, word, revision.optional()]), ({ spaces, reader, request }, [name, path, principal, expected]) =>
    spaces.memberChange({ reader, name, path, target: principal, join: add, edit: expected === undefined ? undefined : { expected, request } }));
}
function archive(archived: boolean) {
  return worker(z.tuple([...scope, revision]), ({ spaces, reader, request }, [name, path, expected]) =>
    spaces.changeArchive({ reader, name, path, expected, archived, request }));
}
const composeUsage = 'Use space post BOARD CHANNEL TEXT, space mention BOARD CHANNEL TARGET TEXT or space reply BOARD CHANNEL PARENT TEXT, optionally with --as NAME.';
const messageBody = z.union([z.tuple([text]), z.tuple([text, z.literal('--as'), text, text.optional()])]);
function compose(verb: SpacePost[0]) {
  return worker(channelArgs.rest(text), ({ spaces, reader, request }, [board, path, ...content]) => {
    const [first, ...rest] = content;
    if (first === undefined) throw new Error(composeUsage);
    const [body, , name, avatar] = checked(messageBody, verb === 'post' ? content : rest, composeUsage);
    const command: SpacePost = verb === 'post' ? [verb, path, body] : [verb, path, first, body];
    const profile = name === undefined ? undefined : { name, avatar: avatar === 'remove' ? null : avatar };
    return spaces.postCommand({ reader, name: board, request, command, as: profile });
  });
}
const browsing = {
  'export-history': inspect(z.tuple([text, text, text]), ({ spaces, reader }, [name, path, confirmation]) => spaces.exportResponse({ reader, name, path, confirmation }),
    'Use space export-history BOARD CHANNEL CONFIRMATION --output PATH.'),
  file: inspect(z.tuple([text, text, text, text]), ({ spaces, reader }, [name, path, messageId, fileId]) => spaces.fileResponse({ reader, name, path, messageId, fileId }),
    'Use space file BOARD CHANNEL MESSAGE FILE --output PATH.'),
  list: inspect(z.tuple([]), ({ spaces, reader, cursor }) => spaces.list(reader, cursor)),
  info: inspect(boardArgs, ({ spaces, reader }, [name]) => spaces.info(reader, name)),
  create: worker(boardArgs, ({ spaces, reader }, [name]) => spaces.create(reader, name)),
  grants: worker(boardArgs, ({ spaces, reader }, [name]) => spaces.grants(reader, name)),
  schemas: inspect(boardArgs, ({ spaces, reader }, [name]) => spaces.schemas(reader, name)),
  schema: inspect(channelArgs, ({ spaces, reader }, args) => spaces.schema(reader, ...args)),
  'register-schema': worker(channelArgs, ({ spaces, reader }, [name, raw]) => spaces.registerSchema(reader, name, json(raw))),
  unread: worker(z.tuple([word, text.optional(), text.optional()]), ({ spaces, reader, cursor }, [name, path, message]) =>
    spaces.unread({ reader, name, path, message, after: cursor })),
  'mark-read': worker(channelArgs, ({ spaces, reader }, args) => spaces.markRead(reader, ...args)),
  'follow-thread': threadSubscription(true),
  'mute-thread': threadSubscription(false),
  mentions: worker(prefix, ({ spaces, reader, cursor }, [name, path]) => spaces.mentions({ reader, name, path, cursor })),
  'read-mention': worker(z.tuple([...scope, word, revision]), ({ spaces, reader }, [name, path, id, version]) => spaces.openMention({ reader, name, path, id, version })),
  channels: inspect(prefix, ({ spaces, reader, cursor }, [name, path]) => spaces.channels(reader, name, path, cursor)),
  candidates: worker(z.tuple([...scope, text.optional()]), ({ spaces, reader, cursor }, [name, path, filter]) =>
    spaces.candidates({ reader, name, path, search: filter, cursor })),
  profiles: worker(channelArgs, ({ spaces, reader }, args) => spaces.composerProfiles(reader, ...args)),
  threads: inspect(channelArgs, ({ spaces, reader, cursor }, [name, path]) => spaces.threads({ reader, name, path, after: cursor })),
  thread: inspect(z.tuple([...scope, word]), ({ spaces, reader, cursor }, [name, path, selected]) => spaces.thread({ reader, name, path, selected, after: cursor })),
  post: compose('post'),
  mention: compose('mention'),
  reply: compose('reply'),
  members: inspect(z.tuple([...scope, text.optional()]), ({ spaces, reader, cursor }, [name, path, group]) =>
    spaces.members({ reader, name, path, after: cursor, group })),
  'member-add': changeMember(true),
  'member-remove': changeMember(false),
  'channel-info': inspect(channelArgs, ({ spaces, reader }, args) => spaces.channelInfo(reader, ...args)),
  archive: archive(true),
  reopen: archive(false)
};
const managing = {
  'preview-export': worker(channelArgs, ({ spaces, reader }, args) => spaces.previewExport(reader, ...args)),
  'preview-history': worker(z.tuple([...scope, text, keepDocument]), ({ spaces, reader }, [name, path, source, keep]) =>
    spaces.transferHistory({ reader, name, path, digest: source, confirmation: undefined, keepDoc: !!keep })),
  'import-history': worker(z.tuple([...scope, text, text, keepDocument]), ({ spaces, reader }, [name, path, source, confirm, keep]) =>
    spaces.transferHistory({ reader, name, path, digest: source, confirmation: confirm, keepDoc: !!keep })),
  'search-history': worker(one, ({ spaces, reader, cursor }, [name, path, query]) => spaces.searchHistory({ reader, name, path, query, after: cursor })),
  watchers: worker(channelArgs, ({ spaces, reader, cursor }, [name, path]) => spaces.listWatchers({ reader, name, path, before: cursor })),
  watcher: worker(one, ({ spaces, reader, cursor }, [name, path, gen]) => spaces.inspectWatcher({ reader, name, path, gen, before: cursor })),
  'preview-watcher': worker(one, ({ spaces, reader }, [name, path, raw]) => spaces.previewWatcher({ reader, name, path, input: json(raw) })),
  'install-watcher': worker(two, ({ spaces, reader, request }, [name, path, expected, raw]) =>
    spaces.installWatcher({ reader, name, path, input: json(raw), expected, request })),
  'stop-watcher': worker(one, ({ spaces, reader }, [name, path, gen]) => spaces.stopWatcher({ reader, name, path, gen })),
  'remind-watcher': worker(three, ({ spaces, reader, request }, [name, path, gen, delay, body]) => spaces.remindWatcher({ reader, name, path, gen, delay, text: body, request })),
  rules: worker(channelArgs, ({ spaces, reader }, [name, path]) => spaces.rules({ reader, name, path })),
  'preview-rule': worker(one, ({ spaces, reader }, [name, path, raw]) => spaces.previewRule({ reader, name, path, input: json(raw) })),
  'apply-rule': worker(two, ({ spaces, reader, request }, [name, path, version, raw]) =>
    spaces.applyRule({ reader, name, path, version: Number(version), input: json(raw), request })),
  'test-rules': worker(three, ({ spaces, reader }, [name, path, source, kind, body]) => spaces.testRules({ reader, name, path, source, kind, text: body })),
  schedules: worker(z.tuple([...scope, text.optional(), text.optional()]), ({ spaces, reader }, [name, path, state, message]) => {
    if (state && !['pending', 'all'].includes(state)) throw new Error('Choose pending or all for schedules.');
    return spaces.schedules({ reader, name, path, re: message, all: state === 'all' });
  }),
  'cancel-schedule': worker(one, ({ spaces, reader }, [name, path, id]) => spaces.cancelSchedule({ reader, name, path, id })),
  integrations: worker(channelArgs, ({ spaces, reader }, [name, channel]) => spaces.integrationStatus({ reader, name, channel })),
  'integration-access': worker(one, ({ spaces, reader }, [name, channel, key]) => spaces.integrationAccess({ reader, name, key, channel })),
  install: worker(z.tuple([...scope, text, text, text, text]), ({ spaces, reader, request }, [name, channel, key, platform, agent, destination]) =>
    spaces.install({ reader, name, spec: { channel, key, platform, agent, destination }, request })),
  references: worker(one, ({ spaces, reader, cursor }, [name, path, id]) => spaces.references({ reader, name, path, id, after: cursor })),
  'open-reference': worker(two, ({ spaces, reader }, [name, path, id, key]) => spaces.openReference({ reader, name, path, id, key })),
  message: inspect(one, ({ spaces, reader }, [name, path, id]) => spaces.message({ reader, name, path, id })),
  history: inspect(channelArgs, ({ spaces, reader, cursor }, [name, path]) => spaces.history({ reader, name, path, after: cursor })),
  access: inspect(channelArgs, ({ spaces, reader }, args) => spaces.explain(reader, ...args)),
  revoke: worker(channelArgs, ({ spaces, reader, request }, [name, id]) => spaces.revoke({ reader, name, id, request })),
  channel: worker(z.tuple([...scope, z.literal('private').optional()]), ({ spaces, reader, request }, [name, path, visibility]) =>
    spaces.channel({ reader, name, path, privateChannel: !!visibility, request })),
  grant: worker(two, ({ spaces, reader, request }, [name, pattern, target, rights]) => spaces.grant({ reader, name, pattern, target, rights, request }))
};
const spaceCommands = new Map(Object.entries({ ...browsing, ...managing }));

function commandCursor(cursor: unknown) {
  if (cursor == null || typeof cursor === 'string') return cursor ?? undefined;
  throw new Error('Supply a named Board cursor from the previous response.');
}

export function runSpaceCommand(spaces: BoardSpaces, board: BoardService, { reader, words: [verb = '', ...values], request, cursor, signal }: CommandArgs) {
  if (verb === 'profile' || verb === 'picture') {
    const target = profileTarget.safeParse(values);
    if (target.success) {
      const [name, principal] = target.data;
      return spaces.profile({ reader, name, target: principal, requestSignal: signal })
        .then(profile => verb === 'picture' ? board.profiles.pictures.response(profile) : profile);
    }
  }
  const command = spaceCommands.get(verb);
  if (!command?.observer && reader.credential && board.agentAccess.enrollment(reader.credential, 'reader')) throw denied();
  if (!command) throw new Error(spaceUsage);
  return command.run({ spaces, reader, request, get cursor() {
    return commandCursor(cursor);
  } }, values);
}
