import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REST, Routes, type APIChannel, type APIMessage } from 'discord.js';
import { nativeReply } from '../../src/forum-native.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { postReceipt } from '../../src/forum-api.js';
import { discordId } from '../../src/forum-task.js';
import { configPath, discordToken } from '../../src/install.js';
import { conversation, scriptedRelay } from '../forum-conversation.js';
import { restartTrial, workerProcess } from './forum-cutover.js';
import { handoffTrial } from './forum-handoff.js';
import { transferTrial } from './forum-transfer.js';
import { notesTrial } from './forum-notes.js';
import { writingTrial } from './forum-text.js';
import { planTrial, stopPlanTrial } from './forum-plan.js';
import { createTrial } from './forum-create.js';
import { adoptTrial } from './forum-adopt.js';
import { pauseTrial } from './forum-holds.js';
import { choiceTrial } from './forum-choices.js';
import { linkTrial } from './forum-result-link.js';

async function live(mode: string) {
  assert(['codex', 'claude', 'transfer', 'writing', 'choices', 'pause', 'adopt', 'create', 'plan', 'stop-plan', 'notes', 'result-link', 'replan', 'cutover', 'cutover-codex', 'cutover-claude', 'handoff-codex', 'handoff-claude'].includes(mode),
    'Choose codex, claude, transfer, writing, choices, pause, adopt, create, plan, stop-plan, notes, result-link, replan, cutover, cutover-codex, cutover-claude, handoff-codex or handoff-claude');
  assert(process.env.DISWARM_PILOT_FORUM_ID, 'Set DISWARM_PILOT_FORUM_ID to the ID of swarm-pilot');
  const launch = mode.startsWith('cutover-') || mode.startsWith('handoff-');
  if (launch || mode === 'cutover') assert(process.env.DISWARM_PILOT_RESPONDER_ID, 'Set DISWARM_PILOT_RESPONDER_ID for the separate worker bot');
  const responder = launch || mode === 'cutover' ? discordId(process.env.DISWARM_PILOT_RESPONDER_ID) : undefined;
  const file = launch ? process.env.DISWARM_AGENT_TOKEN_FILE : undefined;
  if (launch) assert(file, 'Set DISWARM_AGENT_TOKEN_FILE for the separate worker bot');
  const harness = mode.endsWith('claude') ? 'claude' : 'codex';
  const config = await Bun.file(configPath()).json();
  const forum = discordId(process.env.DISWARM_PILOT_FORUM_ID);
  assert(forum === config.boardForumId && forum !== config.channelId, 'Check the pilot forum ID against boardForumId');
  const token = discordToken();
  assert(token, 'Missing pilot bot token');
  const rest = new REST({ retries: 0 }).setToken(token);
  const parent = await rest.get(Routes.channel(forum)) as APIChannel;
  assert('guild_id' in parent && parent.guild_id === config.guildId && parent.name === 'swarm-pilot', 'Unexpected pilot forum');
  const agent = await ForumAgent.connect(rest, forum);
  const site = { rest, guild: agent.guild, forum, actor: agent.me };
  const dir = await mkdtemp(mode === 'transfer' ? join(process.cwd(), '.diswarm-transfer-') : join(tmpdir(), 'diswarm-chat-'));
  const posts = new Set<string>();
  const created = (id: string) => {
    posts.add(id);
    console.log('Scripted actor · https://discord.com/channels/' + site.guild + '/' + id);
  };
  try {
    if (mode === 'result-link' || mode === 'replan') {
      const source = discordId(process.env.DISWARM_PILOT_RESULT_POST);
      const trial = await linkTrial(rest, { actor: agent.me, forum, source, created, edit: mode === 'replan' });
      console.log(JSON.stringify({ ...trial, discord: 'swarm-pilot', scriptedUser: true, bots: 1 }));
      return;
    }
    if (mode === 'writing' || mode === 'choices' || mode === 'pause' || mode === 'adopt' || mode === 'create' || mode === 'plan' || mode === 'stop-plan' || mode === 'notes') {
      const run = { writing: writingTrial, choices: choiceTrial, pause: pauseTrial, adopt: adoptTrial, create: createTrial, plan: planTrial, 'stop-plan': stopPlanTrial, notes: notesTrial }[mode];
      const trial = await run(rest, forum, agent.me, created);
      console.log(JSON.stringify({ ...trial, discord: 'swarm-pilot', scriptedUser: true, bots: 1 }));
      return;
    }
    if (mode === 'transfer') {
      const starter = await rest.post(Routes.threads(forum), { body: {
        name: 'Scripted file transfer check', message: {
          content: 'Checking file recovery after a lost response. No action needed.', allowed_mentions: { parse: [] }
        }
      } });
      const id = postReceipt.parse(starter).id;
      created(id);
      const transfer = await transferTrial(rest, { forum, actor: agent.me, post: id, dir });
      console.log(JSON.stringify({ ...transfer, discord: 'swarm-pilot', scriptedUser: true }));
      return;
    }
    if (mode.startsWith('handoff-')) {
      assert(responder && file);
      const run = workerProcess(dir, { forum, bot: responder, file });
      const result = await handoffTrial(agent, { dir, worker: responder, harness, run, created });
      console.log(JSON.stringify({ ...result, discord: 'swarm-pilot', scriptedUser: true }));
      return;
    }
    const trial = responder && file
      ? await restartTrial(site, responder, harness, workerProcess(dir, { forum, bot: responder, file }))
      : responder
      ? { mode: 'automatic' as const, worker: responder, timeoutMs: 90000, settleMs: 5000 }
      : scriptedRelay(site, dir, history => nativeReply(harness, 'Reply to the last user message in this conversation.\n' + history));
    const result = await conversation(site, trial, created);
    console.log(JSON.stringify({ ...result, harness: mode === 'cutover' ? undefined : harness, responder, scriptedUser: true,
      restartReplies: file ? 0 : undefined }));
    if (trial.mode === 'relay') console.log('Relay exercise only. Automatic chat remains unverified.');
  } finally {
    await rm(dir, { recursive: true, force: true });
    for (const post of posts) {
      const rows = await rest.get(Routes.channelMessages(post), { query: new URLSearchParams({ limit: '100' }) }) as APIMessage[];
      if (rows.length < 100 && rows.some(m => m.id === post && m.author.id === site.actor) &&
          rows.every(m => m.channel_id === post && m.author.bot && !m.webhook_id &&
            (m.author.id === site.actor || m.author.id === responder)))
        await rest.patch(Routes.channel(post), { body: { archived: true } });
    }
  }
}

if (import.meta.main) await live(process.argv[2] ?? '');
