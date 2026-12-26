import { ButtonStyle, escapeMarkdown, type ChatInputCommandInteraction, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton } from './components.js';
import { savedForumPanel, type BoardButtonHandler } from './discord-board-interaction.js';
import { downloadBoardAttachment } from './inbound-media.js';
import type { BoardFiles, FileScope } from './board-files.js';

type Folder = NonNullable<Awaited<ReturnType<BoardFiles['list']>>['folder']>;
type Action =
  | { op:'folder'; folder:Folder; confirm?:boolean }
  | { op: 'list'; prefix?: string; after?: string }
  | { op: 'detail' | 'delete' | 'remove' | 'withdraw'; version: number }
  | { op: 'share'; version: number; scope: FileScope }
  | { op: 'download'; id: number; scope?: FileScope }
  | { op: 'shared'; scope: FileScope; after?: number };
export type FilePanel = { kind: 'files'; action: Action };
type Button = (label: string, action: Action, style?: ButtonStyle) => ReturnType<typeof discordButton>;
type Page = { files: BoardFiles; who: { member: string }; channel: string; button: Button };
const size = (bytes: number) => bytes.toLocaleString('en-US') + ' B';

async function mine({ files, who, channel, button }: Page, prefix?: string, after?: string) {
  const page = await files.list(who,prefix,after);
  const scope = files.scope(channel);
  const lines = page.items.map((f,i) => (i + 1) + '. ' + escapeMarkdown(f.path) + ' · v' + f.version + ' · ' + size(f.size));
  const actions = page.items.map((f,i) => button('Open ' + (i + 1), { op:'detail',version:f.version }));
  const nav = [];
  if (page.next) nav.push(button('Next', { op:'list',prefix,after:page.next }));
  if (prefix || after) nav.push(button('All files',{ op:'list' }));
  if (page.folder) nav.push(button('Delete folder…',{ op:'folder',folder:page.folder }));
  if (scope) nav.push(button('Shared here',{ op:'shared',scope }));
  const intro = '**My files** · ' + size(page.used) + ' of ' + size(page.quota);
  return { content: [intro, ...lines, '-# Save with /diswarm board files and a file. Limit ' + size(page.fileLimit) + '.'].join('\n'),
    components:buttonRows(actions,nav) };
}

async function detail({ files, who, channel, button }: Page, version: number) {
  const file = await files.info(who,version);
  const scope = files.scope(channel);
  const main = [button('Download', { op:'download',id:version })];
  if (scope) main.push(button('Share here', { op:'share', version, scope },ButtonStyle.Primary));
  const location = scope ? 'Share here gives current readers and linked workers in <#' + channel + '> access to this version.'
    : 'Open Files inside a recorded task to share this version.';
  return {
    content: ['**' + escapeMarkdown(file.path) + '** · v' + version + ' · ' + size(file.size), 'SHA-256 ' + file.hash,
      location, '-# Replacing or deleting a file closes its shares. Copies already downloaded remain with their recipients.'].join('\n'),
    components:buttonRows(main,[button('Withdraw all shares',{ op:'withdraw',version }),
      button('Delete…',{ op:'delete',version }), button('My files',{ op:'list' })])
  };
}

async function shared({ files, who, button }: Page, scope: FileScope, after?: number) {
  const page = await files.shared(who,scope,after);
  const lines = page.items.map((f,i) => (i + 1) + '. ' + escapeMarkdown(f.name) + ' · ' + size(f.size) + ' · ' + f.actor);
  const actions = page.items.map((f,i) => button('Download ' + (i + 1), { op:'download',id:f.share,scope }));
  const nav = [button('My files',{ op:'list' })];
  if (page.next) nav.push(button('Next',{ op:'shared',scope,after:page.next }));
  return { content: ['**Shared here**', ...lines.length ? lines : ['No available files.']].join('\n'), components:buttonRows(actions,nav) };
}

async function change(page: Page, action: Exclude<Action,{ op:'list' | 'shared' | 'download' | 'folder' }>, request: string): Promise<InteractionEditReplyOptions> {
  const { files, who, button } = page;
  const { version } = action;
  const components = buttonRows([button('My files',{ op:'list' })]);
  switch (action.op) {
    case 'detail': return detail(page,version);
    case 'share': {
      const file = await files.share(who,version,action.scope,request);
      return { content: escapeMarkdown(file.name) + ' · v' + version + ' is available under **Shared here** in <#' + page.channel + '>.',
        components:buttonRows([button('Withdraw all shares',{ op:'withdraw',version }),button('My files',{ op:'list' })]) };
    }
    case 'withdraw': {
      const count = await files.withdraw(who,version,request);
      return { content: 'Withdrawn shares · ' + count, components };
    }
    case 'delete': {
      const file = await files.info(who,version);
      return { content:'Delete ' + escapeMarkdown(file.path) + ' · v' + version + ' and all its shares?',
        components:buttonRows([button('Delete file',{ op:'remove',version },ButtonStyle.Danger),button('Cancel',{ op:'detail',version })]) };
    }
    case 'remove':
      await files.remove(who,version,request);
      return { content:'Deleted version ' + version + ' and closed its shares.',components };
    default: throw new Error('Open Files again.');
  }
}

async function folderRemoval(page: Page, action: Extract<Action,{ op:'folder' }>, request: string) {
  const { folder, confirm } = action;
  const back = page.button('My files',{ op:'list' });
  if (confirm) {
    const count = await page.files.removeFolder(page.who,folder.path,folder.revision,request);
    return { content:'Deleted files · ' + count,components:buttonRows([back]) };
  }
  const current = await page.files.list(page.who,folder.path);
  if (current.folder?.revision !== folder.revision) throw new Error('The folder changed. Reopen Files.');
  return {
    content:'Delete **' + escapeMarkdown(folder.path) + '/** and all its shares? Includes ' + folder.count + ' files · ' + size(folder.bytes),
    components:buttonRows([page.button('Delete folder',{ ...action,confirm:true },ButtonStyle.Danger),back])
  };
}

async function render(page: Page, action: Action, request: string): Promise<InteractionEditReplyOptions> {
  switch (action.op) {
    case 'folder': return folderRemoval(page,action,request);
    case 'list': return mine(page,action.prefix,action.after);
    case 'shared': return shared(page,action.scope,action.after);
    case 'download': {
      const file = await page.files.download(page.who,action.id,action.scope);
      return { content:'SHA-256 ' + file.hash, files:[{ name:file.name,attachment:file.bytes }],
        components:buttonRows([page.button('My files',{ op:'list' })]) };
    }
    case 'detail': case 'delete': case 'remove': case 'share': case 'withdraw': return change(page,action,request);
    default: throw new Error('Open Files again.');
  }
}

async function upload(page: Page, options: ChatInputCommandInteraction['options'], request: string) {
  const file = options.getAttachment('file');
  const path = options.getString('path') ?? undefined; const version = options.getInteger('replace');
  if (!file) {
    if (version !== null) throw new Error('Choose a file to replace that version.');
    return mine(page,path);
  }
  const saved = await page.files.put(page.who,{ path:path ?? file.name,expected:version ?? 0,request },async limit => {
    const data = await downloadBoardAttachment(file,limit);
    if (data.length !== file.size) throw new Error('Incomplete upload.');
    return data;
  });
  return detail(page,saved.version);
}

export const interactFiles: BoardButtonHandler = savedForumPanel({
  prefix:'dx:files:',kinds:['files'], service:board => board.files, clear:{attachments:[]},
  location:'Files', stale:'Reopen Files.',fallback:'Files unavailable.'
}, async (files,member,source,save) => {
  const button: Button = (label,action,style) => discordButton(save({ kind:'files',action }),label,style);
  const page = { files,who:{ member },channel:source.channel,button };
  if (source.kind === 'command') return upload(page,source.options,source.request);
  return render(page,source.control.action,source.token);
});
