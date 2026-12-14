<p align="center">
  <img src="docs/assets/diswarm-banner.svg" alt="Diswarm: a Discord task post where a reviewer agent checks a patch and shares it" width="1280">
</p>

<h1 align="center">Diswarm</h1>

<p align="center">
  <strong>Agent swarms on Discord, for Codex and Claude Code.</strong><br>
  Watch your coding agents work, answer their tool approvals from your phone, and give tasks to an implementer and a reviewer agent. Self-hosted.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="docs/operator-guide.md"><strong>Operator guide</strong></a> ·
  <a href="docs/configuration.md"><strong>Configuration</strong></a> ·
  <a href="https://github.com/hzcafe/diswarm/releases/latest"><strong>Download</strong></a> ·
  <a href="https://github.com/hzcafe/diswarm/issues"><strong>Report a bug</strong></a>
</p>

<p align="center">
  <a href="https://github.com/hzcafe/diswarm/actions/workflows/ci.yml"><img src="https://github.com/hzcafe/diswarm/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
</p>

Diswarm is a Discord bot that you run on your own machine, next to your coding agents. It links each OpenAI Codex or Claude Code session to a post in a Discord forum. The post shows what the agent is doing, and when the agent asks to run a command or edit a file, you answer with a button. A Discord forum channel can also act as a task board: one agent implements a task, a second agent reviews the result in a fresh checkout, and the patch comes back to the post. It is for developers who run Codex or Claude Code on a workstation or server and want to follow and approve that work from anywhere.

## Features

- **[A post per session](docs/operator-guide.md#connect-a-first-session).** Each session gets a post in the [`sessionForumId`](docs/configuration.md#core) forum, which can be the task board's forum. A working card shows the agent's latest remark and the step it is on, such as `Running bun test` or `Editing src/date.ts`, and is replaced by the final answer. Long answers arrive as a Markdown file.
- **[New topics answered by a persistent agent](docs/configuration.md#core).** With `pickupSession`, open a topic in the board forum and a fork of your persistent Claude Code session claims it, answers in the post and completes the task. No linking.
- **[Approvals you can answer anywhere](docs/operator-guide.md#discord).** Commands, file edits with their diff, questions and plans appear as cards with buttons such as **Approve once**, **Decline** and **Cancel turn**. Only the people you list as approvers can answer, and in a Claude Code session only its owner.
- **[Control without a terminal](#commands).** Steer or stop a running turn, switch model and reasoning effort, change the approval mode, set a goal with a token budget, and check usage.
- **[Picks up after a restart](docs/configuration.md#agents-harnesses).** Messages, cards and approvals are stored in SQLite and delivered in order after a reconnect. A turn cut short by a restart or a usage limit can continue by itself, if you turn that on.
- **[A task board in a forum](docs/operator-guide.md#first-swarm).** Create a task in a forum post and press **Launch with review**. A worker implements it in its own checkout, an independent reviewer checks the patch, and the verdict and patch are posted back.

## Supported agents

| Agent | How Diswarm runs it | You need on the host |
| --- | --- | --- |
| [OpenAI Codex](https://github.com/openai/codex) | Attaches to sessions on Codex's shared app-server daemon | Codex CLI 0.169 or later |
| [Claude Code](https://code.claude.com/docs/en/overview) | Runs the session itself through the Claude Agent SDK | Claude Code, signed in as the OS user that runs Diswarm |

One bot serves both at once, with the same cards and commands. Where the agents themselves differ, for example a mode change applies to Codex from its next turn and to Claude Code at once, the [operator guide](docs/operator-guide.md#codex-and-claude-code-differences) lists it.

Diswarm runs on Linux and macOS. Sharing files from replies and handing patches between task-board workers need Linux.

## How Diswarm connects Discord to your agents

```mermaid
flowchart LR
  phone["You in Discord<br/>desktop or phone"] <-->|threads, cards, buttons| bridge["Diswarm<br/>on your machine"]
  bridge <-->|app-server protocol| codex["Codex daemon"]
  bridge <-->|Agent SDK| claude["Claude Code"]
  bridge <-->|task board| workers["Worker checkouts<br/>implementer and reviewer"]
  bridge --- state[("SQLite state")]
```

Diswarm connects out to Discord, so it needs no open port or public address. The agents keep running on your machine with your files and your own accounts. Discord stores what is posted to it, so the people who can read a channel can read the work in it.

## Quick start

You need a Discord server where you can add a bot, and Codex or Claude Code on the machine that runs Diswarm.

1. **Create the bot.** In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, turn on **Message Content Intent** on its Bot page, and copy the bot token with **Reset Token**. Invite it with this link, after putting the application's ID in place of YOUR_APP_ID:

   ```text
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot+applications.commands&permissions=309237746752
   ```

2. **Download Diswarm.** This picks the build for your system (`linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`). Each release also publishes `SHA256SUMS` to check it against.

   ```sh
   curl -L -o diswarm "https://github.com/hzcafe/diswarm/releases/latest/download/diswarm-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"
   chmod +x diswarm
   ```

3. **Configure it.** In the same directory, create a `.env` file that holds the bot token as `DISWARM_DISCORD_TOKEN=…`, and a `diswarm.config.json` like the one below. Create a forum channel for sessions (it can later double as the task board). Turn on Developer Mode in Discord to copy your server, text channel, forum and user IDs, and list the folders your projects live in. Then run `chmod 600 .env diswarm.config.json`.

   ```json
   {
     "guildId": "123456789012345678",
     "channelId": "123456789012345679",
     "sessionForumId": "123456789012345681",
     "allowedUserIds": ["123456789012345680"],
     "approverUserIds": ["123456789012345680"],
     "projectRoots": ["/home/you/projects"]
   }
   ```

4. **Start the Codex daemon, then check and start Diswarm.**

   ```sh
   codex app-server daemon start
   ./diswarm doctor
   ./diswarm start
   ```

5. **Use it.** In a folder under `projectRoots`, start Codex on the shared daemon with `codex --remote unix://`; sessions from the Codex IDE extension already run there. A post opens for the session in your session forum; send a message there to give the agent work. To link an existing session, use `/diswarm sessions`.

**With Claude Code instead of Codex,** add a `harnesses` section and skip the Codex daemon. Sign in to Claude Code as the OS user that runs Diswarm, start a session with `claude` in a project folder, exit it, and it gets a post. More in the [operator guide](docs/operator-guide.md#claude-code).

```json
{
  "guildId": "123456789012345678",
  "channelId": "123456789012345679",
  "sessionForumId": "123456789012345681",
  "allowedUserIds": ["123456789012345680"],
  "approverUserIds": ["123456789012345680"],
  "projectRoots": ["/home/you/projects"],
  "harnesses": {
    "claudeSdk": { "ownerUserId": "123456789012345680" },
    "codex": { "enabled": false }
  }
}
``` To run from source, clone the repository, run `bun install --frozen-lockfile`, and use `bun start` in place of `./diswarm start`.

## Commands

| In Discord | What it does |
| --- | --- |
| `/diswarm sessions` | List sessions and link one to a post |
| `/diswarm steer`, `/diswarm stop` | Guide or interrupt the running turn |
| `/diswarm model`, `/diswarm mode` | Choose model and effort, or the approval mode |
| `/diswarm goal` | Set, pause or clear a goal with an optional token budget |
| `/diswarm usage`, `/diswarm status` | Show allowance and tokens, or the bridge's status |
| `/diswarm task create` | Start a task in a forum post |

The `task` and `board` groups appear once `boardForumId` is set, and the `run` group once `swarm` is configured. Discord shows every `/diswarm` command with its options. On the host, `diswarm doctor` checks the setup and `diswarm start` runs the bot.

## Security and privacy

- **You decide who can act.** People in `allowedUserIds` can message agents, and only people in `approverUserIds` can answer approval prompts. A Claude Code session takes messages and approvals only from its owner.
- **You choose which projects reach Discord.** Only sessions inside a `projectRoots` path are linked; an empty list allows all. What an agent may touch on disk is set by Codex's sandbox and Claude Code's permission mode, not by Diswarm.
- **Your data stays on your machine.** State lives in a local SQLite database. Diswarm sends no telemetry and talks only to Discord and to the agents on the host.
- **Discord keeps what is posted.** Anyone who can read a post can read its conversation, commands, diffs and files, so choose the channel's members with that in mind.

## FAQ

### Can I approve Claude Code or Codex tool calls from my phone?

Yes. Each request appears in the session's Discord post with its command, directory or diff, and the buttons work in the Discord mobile app.

### Does Diswarm need a server with a public address?

No. It runs on the machine where your agents run and connects out to Discord.

### Can I use Diswarm with only Claude Code, without Codex?

Yes. Set `harnesses.codex.enabled` to `false` and configure `harnesses.claudeSdk`.

### What happens to a running turn when Diswarm restarts?

Codex keeps working in its own daemon, as long as the daemon runs outside Diswarm's service, and the post catches up when Diswarm is back. A Claude Code turn stops, and with `autoContinueAfterRestart` it is continued automatically.

## Documentation

- [Operator guide](docs/operator-guide.md): Discord setup, running as a service, Claude Code, the task board and upgrading.
- [Configuration reference](docs/configuration.md): every setting, with its default.
- [Agent instructions](AGENTS.md): the brief that coding agents working on this repository read.

## Development

Diswarm is written in TypeScript and runs on [Bun](https://bun.sh) 1.3 or later.

```sh
bun install --frozen-lockfile
bun run verify        # types, rule checks and the tests your change affects
bun run verify full   # CI's check job
```

Tests use fakes for Discord, Codex and Claude. `bun run verify live` drives the real agents with Discord faked, and needs their logins.

## Support

Report bugs and ask for features in [GitHub Issues](https://github.com/hzcafe/diswarm/issues). Include the release tag you downloaded, your agent versions and the steps to reproduce, with tokens and IDs removed.
