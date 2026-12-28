import { discordToken } from '../src/install.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ChannelType, ComponentType, REST, Routes, type APIChannel, type APIMessage, type APIThreadChannel, type APIUser } from 'discord.js';
import { discordMediaURL, downloadBoardAttachment } from '../src/inbound-media.js';
import { deliveryNonce } from '../src/render.js';
import type { UploadedFile } from '../src/types.js';

const brief = 'Write the receipt line from the coordinator’s reply in the recorded task discussion to receipt.txt, followed by exactly one newline. Change only receipt.txt. The independent reviewer should apply the candidate in a fresh checkout and compare the file with that same reply.';
const pilotBrief = (fixture: boolean) => fixture ? 'This pilot uses a scripted approval and a fixture implementer. A separate Codex worker reviews the submitted patch.\n\n' + brief : brief;
const mentions = { parse: [], replied_user: false };
const messageBody = (m: APIMessage) => [m.content,...(m.components ?? []).flatMap(c =>
  c.type === ComponentType.Container ? c.components.filter(part => part.type === ComponentType.TextDisplay).map(part => part.content) : [])].join('\n');

export class PilotForum {
  private constructor(private readonly rest: REST, readonly guild: string, readonly forum: string, readonly bot: string) {}

  static async connect(guild: string, forum?: string) {
    const token = discordToken();
    assert(forum && token, 'Configure a pilot forum and Discord bot token');
    const rest = new REST().setToken(token);
    const [me, parent] = await Promise.all([rest.get(Routes.user('@me')) as Promise<APIUser>,
      rest.get(Routes.channel(forum)) as Promise<APIChannel>]);
    assert(me.bot && parent.type === ChannelType.GuildForum && parent.guild_id === guild);
    return new PilotForum(rest, guild, forum, me.id);
  }

  async open(fixture = false) {
    const thread = await this.rest.post(Routes.threads(this.forum), { body: {
      name: fixture ? 'Automated swarm pilot · scripted approval' : 'Automated swarm pilot · receipt review',
      message: { content: pilotBrief(fixture), allowed_mentions: mentions }
    } }) as APIThreadChannel;
    assert(thread.parent_id === this.forum && thread.owner_id === this.bot);
    return thread.id;
  }

  async openPlanning(goal:string, scenario:'plan a change'|'review a repository'|'run with a token budget'='plan a change') {
    const t=await this.rest.post(Routes.threads(this.forum),{body:{
      name:'Automated swarm pilot · '+scenario,message:{content:goal,allowed_mentions:mentions}
    }}) as APIThreadChannel;
    assert(t.parent_id===this.forum && t.owner_id===this.bot);
    return this.read(t.id,t.id);
  }

  async openDependent(joined=false) {
    const content =
      'Compute the SHA-256 of receipt.txt in your checkout. Return the full lowercase digest in the final summary. This task consumes the independently reviewed receipt patch.' + (joined?' Add only digest.txt with that digest followed by one newline. The independent reviewer must verify the patch in its own checkout and report the digest.':'');
    const post = (await this.rest.post(Routes.threads(this.forum), {
      body: {
        name: 'Automated swarm pilot · verify reviewed receipt',
        message: { content, allowed_mentions: mentions }
      }
    })) as APIThreadChannel;
    assert(post.parent_id === this.forum && post.owner_id === this.bot);
    const starter = await this.read(post.id, post.id);
    assert.equal(starter.content, content);
    return starter;
  }
  async read(channel: string, message: string) {
    const result = await this.rest.get(Routes.channelMessage(channel, message)) as APIMessage;
    assert(result.id === message && result.channel_id === channel && result.author.id === this.bot);
    return result;
  }

  private async send(channel: string, key: string, content: string, replyTo?: string) {
    const sent = await this.rest.post(Routes.channelMessages(channel), {
      body: { content, allowed_mentions: mentions, nonce: deliveryNonce(channel + ':' + key), enforce_nonce: true,
        ...(replyTo && { message_reference: { message_id: replyTo } }) }
    }) as APIMessage;
    return this.read(channel, sent.id);
  }

  analyticsQuestion(channel:string, agent:string) {
    return this.send(channel,'analytics-question','Scripted analytics check for @[agent:'+agent+']. Please acknowledge the existing evidence. The task brief is unchanged.');
  }

  async inputs(channel: string, fixture = false) {
    const starter = await this.read(channel, channel);
    assert.equal(starter.content, pilotBrief(fixture));
    const line = 'forum-' + randomUUID();
    const reply = await this.send(channel, 'input', 'Expected receipt line (follow with one newline)\n' + line, starter.id);
    assert.equal(reply.message_reference?.message_id, starter.id);
    const captured = /^Expected receipt line \(follow with one newline\)\n(forum-[a-f0-9-]+)$/.exec(reply.content);
    assert.equal(captured?.[1], line);
    return { starter, reply, expected: Buffer.from(captured[1] + '\n') };
  }

  async planFile(channel: string, task: string, assignee?: string, labelQueue = false) {
    const document = [{ key:'archive',text:'Archive the verified receipt',needs:['verify'] },
      { key:'verify',text:'Record the independently reviewed receipt',for:assignee,labels:labelQueue ? {lane:'verify'} : undefined,needs:[{id:task}] }];
    const sent = await this.rest.post(Routes.channelMessages(channel), {
      body: { content:'Scripted plan import fixture',allowed_mentions:mentions },
      files:[{ name:'plan.json',data:Buffer.from(JSON.stringify(document)),contentType:'application/json' }]
    }) as APIMessage;
    const entry = await this.read(channel,sent.id);
    const file = entry.attachments[0];
    assert(file && entry.attachments.length === 1 && file.filename === 'plan.json');
    return { message:entry.id,file:{name:file.filename,url:file.url,size:file.size,contentType:file.content_type ?? null} };
  }

  async planSummary(channel: string, message: string, key: string) {
    const summary = await this.read(channel,message);
    const list = await this.rest.get(Routes.channelMessages(channel),{query:new URLSearchParams({limit:'100'})}) as APIMessage[];
    assert(list.some(m => m.id === channel),'The check needs a complete pilot post');
    const text = 'Applied plan '+key+' · 2 tasks';
    assert(JSON.stringify(summary.components).includes(text));
    assert.equal(list.filter(m => JSON.stringify(m.components ?? []).includes(text)).length,1);
  }

  async candidate(channel: string, message: string, receipt: UploadedFile, size?: number) {
    const sent = await this.read(channel, message);
    const files = sent.components?.filter(c => c.type === ComponentType.Container)
      .flatMap(c => c.components.filter(item => item.type === ComponentType.File)) ?? [];
    const file = files.find(f => f.file.attachment_id === receipt.id);
    assert(file, 'The delivered card has no File component matching its stored upload receipt');
    assert.equal(file.name, receipt.name);
    size ??= file.size;
    assert(typeof size === 'number' && size > 0);
    assert.equal(file.size, size);
    const attachment = sent.attachments.find(a => a.id === receipt.id);
    const url = [attachment?.url, file.file.url, file.file.proxy_url].find(u => u && discordMediaURL(u));
    assert(url && new URL(url).pathname.startsWith('/attachments/' + channel + '/' + receipt.id + '/'));
    const source={id:receipt.id,name:receipt.name,url,size,contentType:file.file.content_type ?? null};
    const bytes = await downloadBoardAttachment(source, size);
    assert.equal(bytes.length, size);
    return { message, attachment: receipt.id, bytes, source };
  }

  async decision(channel: string, { message, anchor, text, question }: { message: string; anchor: string; text: string; question: string }) {
    const delivered = await this.read(channel,message);
    assert.equal(delivered.message_reference?.message_id,anchor);
    assert.equal(delivered.message_reference.channel_id,channel);
    const messages = await this.rest.get(Routes.channelMessages(channel), { query:new URLSearchParams({ limit:'100' }) }) as APIMessage[];
    assert(messages.length < 100 && messages.some(m => m.id === channel), 'Expected a complete fresh pilot post');
    const bodies = messages.map(messageBody);
    assert.equal(bodies.filter(value => value.includes(text)).length,1);
    assert(!messages.some(m => JSON.stringify(m).includes(question)));
    assert(messageBody(delivered).includes(text));
    return message;
  }

  async verified(channel: string, candidate: string, { verdict, hash, fixture = false }: { verdict: string; hash: string; fixture?: boolean }) {
    const message = await this.send(channel, 'result', (fixture ? 'The workspace fixture accepted the receipt copy. ' : '') + 'Independent Codex review completed.\n' + verdict.slice(0, 1100) +
      '\n\nThe pilot downloaded the attached patch from Discord and applied it in a third checkout. Only receipt.txt changed, and its bytes matched the coordinator’s reply. Verified SHA-256 `' + hash + '`.', candidate);
    await this.rest.put(Routes.channelMessageOwnReaction(channel, message.id, encodeURIComponent('✅')));
    const receipt = await this.read(channel, message.id);
    assert(receipt.reactions?.some(reaction => reaction.me && reaction.emoji.name === '✅'));
    return message.id;
  }

  async failed(channel: string) {
    await this.send(channel, 'failure', 'The automated pilot did not finish verification. This run has no passing result.');
  }
}
