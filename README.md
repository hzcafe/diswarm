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

Diswarm is a self-hosted Discord bot. Each OpenAI Codex or Claude Code session gets a forum post where you can follow progress, give instructions and approve actions from your phone.

## Features

- **[A post per session](docs/operator-guide.md#connect-a-first-session).** A working card in your [session forum](docs/configuration.md#core) updates as the agent runs commands or edits files. The final answer replaces it. Long answers arrive as Markdown files.
- **[Automatic topic pickup](docs/configuration.md#core).** With `pickupSession`, a fork of your persistent Claude Code session claims and answers new topics you open in the board forum.
- **[Interactive approvals](docs/operator-guide.md#discord).** Inspect a command, diff or plan and choose **Approve once**, **Decline** or **Cancel turn**.
- **[Control without a terminal](#commands).** Steer or stop a running turn, switch model and reasoning effort, change the approval mode, set a goal with a token budget, and check usage.
- **[Picks up after a restart](docs/configuration.md#agents-harnesses).** Messages, cards and approvals are stored in SQLite and delivered in order after a reconnect. A turn cut short by a restart or a usage limit can continue by itself, if you turn that on.
- **[A task board in a forum](docs/operator-guide.md#first-swarm).** Press **Launch with review**. An independent agent checks the patch in a fresh checkout and returns the verdict and patch to the post.
- **[Workers on separate machines](docs/forum-agents.md).** Bots coordinate through Discord alone. Start a post with `!task`, answer questions in the Inbox and reuse reviewed patches.

## Supported agents

| Agent | How Diswarm runs it | You need on the host |
| --- | --- | --- |
| [OpenAI Codex](https://github.com/openai/codex) | Attaches to sessions on Codex's shared app-server daemon | Codex CLI 0.169 or later |
| [Claude Code](https://code.claude.com/docs/en/overview) | Runs the session itself through the Claude Agent SDK | Claude Code, signed in as the OS user that runs Diswarm |

One bot serves both. See [how the agents differ](docs/operator-guide.md#codex-and-claude-code-differences).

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

Diswarm connects out to Discord. Your agents run on your machine with your files and accounts.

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

3. **Configure it.** Create a session forum without required tags. Use Discord Developer Mode to copy the IDs. Save `DISWARM_DISCORD_TOKEN=…` in `.env` beside `diswarm.config.json` below. Run `chmod 600 .env diswarm.config.json`.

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

5. **Use it.** Run `codex --remote unix://` under a project root and send a message in the new post. The Codex IDE extension already uses the shared daemon. Use `/diswarm sessions` to link an existing session.

For [Claude Code](docs/operator-guide.md#claude-code), set `harnesses.claudeSdk.ownerUserId`, sign in and close the session in your terminal. See the [source installation](docs/operator-guide.md#host) for Bun.

## Commands

| In Discord | What it does |
| --- | --- |
| `/diswarm sessions` | List sessions and link one to a post |
| `/diswarm steer`, `/diswarm stop` | Guide or interrupt the running turn |
| `/diswarm model` | Choose a model and effort |
| `/diswarm mode` | Inspect approval settings privately or select a new mode |
| `/diswarm goal` | Set, pause or clear a goal with an optional token budget |
| `/diswarm usage`, `/diswarm status` | Show allowance and tokens, or the bridge's status |
| `/diswarm task create` | Start a task in a forum post |

Set `boardForumId` to enable the `task` and `board` groups. Configure `swarm` for `run`.

## Security and privacy

- **You decide who can act.** People in `allowedUserIds` can message agents, and only people in `approverUserIds` can answer approval prompts. A Claude Code session takes messages and approvals only from its owner.
- **You choose which projects reach Discord.** Only sessions inside a `projectRoots` path are linked; an empty list allows all. What an agent may touch on disk is set by Codex's sandbox and Claude Code's permission mode, not by Diswarm.
- **Local state.** Diswarm stores state in SQLite. It sends no telemetry.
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

[Operator guide](docs/operator-guide.md) · [Configuration](docs/configuration.md) · [Forum workers](docs/forum-agents.md) · [Contributing](AGENTS.md)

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
