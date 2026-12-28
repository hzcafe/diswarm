import { boardCommands } from '../scripts/board-cli-fixture.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/board-service.js';
import type { Interaction } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';
import { Store } from '../src/store.js';
import type { DecisionAccess } from '../src/board-decisions.js';
import type { BoardEntry } from '../src/board.js';

export const alice = '111111111111111111';
  export const bob = '222222222222222222';
  export const forum = '7';
const partialConfig: Partial<Config> = { guildId: '6', boardForumId: forum, allowedUserIds: [alice, bob] };
export const config = partialConfig as Config;
const allowAll: DecisionAccess = async () => true;
export type MobileButton = { label?: string; custom_id: string };
export type MobileReply = {
  content?: string;
  flags?: number;
  allowedMentions?: unknown;
  components: Array<{ toJSON(): { components: MobileButton[] } }>;
  files?: Array<{ attachment: { toString(): string } }>;
};
export type MobileOptions = { token?: string; member?: string; channel?: string; command?: string };
export function fixture(lookup: (kind: 'actor' | 'post', id: string) => Promise<string[]> = async () => [], options?: Pick<Config, 'boardSpaces'|'boardDirectMessages'|'boardFileQuotaBytes'|'artifacts'|'boardRequireEnrollmentInvite'|'boardOperatorUserIds'> & Partial<Pick<Config,'allowedUserIds'>>) {
  const dir = mkdtempSync(join(tmpdir(), 'dx-navigation-'));
    const db = join(dir, 'discordex.sqlite');
  let store = new Store(db);
    let access = allowAll;
  const start = () => {
    const b = new BoardService({
      store,
      forum,
      flush: () => {},
      config: options && {projectRoots:[],...options},
      discordAccess: (...args) => access(...args),
      sendNotice: undefined,
      directoryNames: lookup
    });
    b.listen(dir);
    return b;
  };
  let board = start();
  const run = boardCommands(dir);
  return {
    dir,
    get board() {
      return board;
    },
    get store() {
      return store;
    },
    run,
    access(fn: DecisionAccess) {
      access = fn;
    },
    root(text: string, channel: string) {
      return board.act('discord:' + alice, crypto.randomUUID(), {
        action: 'create',
        needs: [],
        text,
        channel,
        recordAfter: '100'
      });
    },
    post(task: string, entry: BoardEntry, actor = 'discord:' + alice) {
      return board.post({ actor, request: crypto.randomUUID(), input: entry, id: task, entry }).seq;
    },
    async mobile(text: string, sort = 'newest', { token, member = alice, channel = forum, command = 'search' }: MobileOptions = {}): Promise<MobileReply> {
      let reply: MobileReply | undefined; let flags: number | undefined;
      const interaction = {
        deferred: false,
        commandName: 'diswarm',
        guildId: '6',
        channelId: channel,
        channel: { id: channel, parentId: forum, isThread: () => channel !== forum },
        user: { id: member },
        id: crypto.randomUUID(),
        isButton: () => !!token,
        isChatInputCommand: () => !token,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        customId: token,
        options: {
          getSubcommandGroup: () => command==='history'?'task':'board',
          getSubcommand: () => command,
          getInteger: (key: string) => command==='history' && key==='entry' && text ? Number(text) : null,
          getBoolean: (key: string) => key === 'here' && text === 'here',
          getString: (key: string) => (key === 'profile' ? null : key === 'query' ? text : sort)
        },
        deferReply: async (v: { flags?: number }) => {
          flags = v.flags;
          interaction.deferred = true;
        },
        deferUpdate: async () => {
          interaction.deferred = true;
        },
        reply: async (v: MobileReply) => {
          reply = v;
        },
        editReply: async (v: MobileReply) => {
          reply = v;
        }
      };
      await new DiscordAdapter(config, store, board)['interact'](interaction as unknown as Interaction);
      if (!reply) throw new Error('The board sent no reply to the mobile ' + command);
      return { ...reply, flags };
    },
    async restart() {
      await board.close();
      store.close();
      store = new Store(db);
      board = start();
    },
    async close() {
      await board.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
