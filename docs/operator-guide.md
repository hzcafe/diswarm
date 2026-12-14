# Operator guide

How to set Diswarm up in Discord and on your machine, run it as a service, and grow from one linked session to a task board with workers. Every setting is listed in the [configuration reference](configuration.md).

**On this page:** [Discord](#discord) · [Host](#host) · [Run as a service on Linux](#run-as-a-service-on-linux) · [Connect a first session](#connect-a-first-session) · [Claude Code](#claude-code) · [Differences](#codex-and-claude-code-differences) · [First swarm](#first-swarm) · [Sharing files](#sharing-files) · [Upgrading](#upgrading) · [Before you add more people](#before-you-add-more-people)

## Discord

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). The bot's display name is the name its messages show.
2. On the bot page, turn on **Message Content Intent**. Diswarm also uses the Guilds and Guild Messages intents, and Guild Message Reactions when `boardForumId` is set; those need no switch.
3. Invite the bot with the `bot` and `applications.commands` scopes and these permissions: View Channel, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, Attach Files and Add Reactions. It does not need Administrator. Put your application's ID in place of YOUR_APP_ID in this link:

   ```text
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot+applications.commands&permissions=309237746752
   ```

4. Turn on Developer Mode in Discord, then copy the server, channel and user IDs you need.
5. For the task board, create a separate forum channel. There the bot needs View Channel, Read Message History, Send Messages (which lets it create posts), Send Messages in Posts and Attach Files, plus Manage Threads to set tags on posts that members create. To show task state, create the tags `Waiting`, `Ready`, `Claimed`, `Blocked`, `Completed`, `Failed` and `Canceled`.

Before you invite others, decide:

- **Who can read.** Discord stores everything posted: conversations, commands, diffs and files. The channel's members, not Diswarm, decide who can see them.
- **Who can act.** `allowedUserIds` can message agents and `approverUserIds` can answer approval prompts. In a linked Codex thread, every allowed person reaches the agent, side conversations included. A Claude Code session takes messages only from its owner.

Try approvals and attachments on desktop and mobile in a test server first.

## Host

1. Install the agents you plan to use: the Codex CLI, Claude Code, or both. Diswarm does not install them. For Codex, run its shared daemon outside Diswarm: `codex app-server daemon bootstrap` sets up lasting management for it, and `codex app-server daemon start` starts it once. A daemon that Diswarm's own service starts runs inside that service and stops with it.
2. Download the binary for your platform from [GitHub Releases](https://github.com/hzcafe/diswarm/releases), save it as `diswarm` and run `chmod +x diswarm`. To run from source instead, install Bun 1.3 or later, run `bun install --frozen-lockfile`, and use `bun src/cli.ts` wherever this guide says `diswarm`.
3. In the directory you run Diswarm from, create `.env` with `DISWARM_DISCORD_TOKEN=` and your bot token, and `diswarm.config.json` from the example. The `.tar.gz` downloads include `.env.example` and `diswarm.config.example.json` to copy. Run `chmod 600 .env diswarm.config.json`.
4. In `projectRoots`, list the absolute paths that sessions may work in. A session is linked only when its project is inside one of them, and an empty list allows every project.

**State.** Everything Diswarm remembers lives in `stateDir`, which defaults to `~/.local/state/diswarm`: the SQLite database and its sidecar files, a lock file, the board's data, a cache of media that people attach, and copies of files agents share. The media cache and the shared-file copies are pruned by age and size; nothing else is. Only one Diswarm can run on a `stateDir` at a time, and a `stateDir` stays tied to the `guildId`, `channelId` and `socketPath` it first ran with; to change those, use a new `stateDir`.

> [!IMPORTANT]
> Before an upgrade, stop Diswarm and copy the whole `stateDir` as one unit, and restore it the same way. Deleting it resets every session link and the delivery history.

## Run as a service on Linux

Diswarm ships a systemd unit for Linux. On macOS, run it in a terminal or write a launchd job of your own.


1. Save this as `~/.config/systemd/user/diswarm.service`, with `WorkingDirectory` set to the directory that holds your `.env` and config, and `ExecStart` pointing at the binary. A source checkout has a similar unit in `deploy/diswarm.service`, which runs `bun src/cli.ts start`.

   ```ini
   [Unit]
   Description=Diswarm
   After=network-online.target
   Wants=network-online.target

   [Service]
   WorkingDirectory=%h/diswarm
   ExecStart=%h/diswarm/diswarm start
   Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
   Restart=on-failure
   OOMPolicy=continue
   UMask=0077

   [Install]
   WantedBy=default.target
   ```

2. Start it and follow its log:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now diswarm
   journalctl --user -u diswarm -f
   ```

3. To keep it running after you log out, run `loginctl enable-linger` for the account. `PATH` must include the `codex` and `claude` commands. `OOMPolicy=continue` keeps Diswarm running if a tool an agent started is killed for memory. Stopping Diswarm leaves a Codex daemon you started yourself running.

## Connect a first session

1. Run `diswarm doctor`. It checks the connection to the Codex daemon and reports whether the bot token and Claude Code are configured. It does not contact Discord.
2. Run `diswarm start`. It registers the `/diswarm` command in your server. If no Codex daemon is running at the default socket, it starts one; under the systemd service that daemon runs inside the service and stops with it, so start the daemon yourself first.
3. Start Codex on the shared daemon in a project root with `codex --remote unix://`. Sessions from the Codex IDE extension already run there. Sessions on the daemon get a thread by themselves while `autoDiscover` is on, as it is by default; otherwise link one with `/diswarm sessions`. Send a message in the thread. A reaction means Diswarm recorded the message, not that the agent has started.

If nothing happens, check in this order: the Codex daemon is running, the token is set, Message Content Intent is on, the invite had both scopes, the channel permissions above, and the log.

## Claude Code

Diswarm runs a linked Claude Code session itself, through the Claude Agent SDK, so no terminal has to stay open.

1. Sign in to Claude Code (`claude`) as the OS user that runs Diswarm.
2. Add your Discord user ID as `harnesses.claudeSdk.ownerUserId`. The owner must be in `allowedUserIds`, and in `approverUserIds` to answer approvals. Restart Diswarm.
3. Start a session with `claude` inside a project root and exit it. With `autoDiscover`, new sessions are linked once no terminal has them open. Otherwise run `/diswarm sessions` and link `claude-sdk/<session-id>`. While a thread uses a session, do not reopen it in a terminal.

```json
{
  "guildId": "100000000000000001",
  "channelId": "100000000000000002",
  "sessionForumId": "100000000000000004",
  "allowedUserIds": ["100000000000000003"],
  "approverUserIds": ["100000000000000003"],
  "projectRoots": ["/srv/projects/app"],
  "harnesses": {
    "claudeSdk": { "ownerUserId": "100000000000000003" }
  }
}
```

The starting approval mode, tools Claude may use without asking, a specific `claude` binary, and continuing turns after a usage limit or a restart are all set under `harnesses.claudeSdk`; see the [configuration reference](configuration.md#agents-harnesses). A host without Codex can set `harnesses.codex.enabled` to `false`.

## First swarm

A swarm runs a task with two agents: an implementer that works in its own checkout, and an independent reviewer that checks the patch in a fresh one.

1. Confirm that a linked session works, and create the task forum described under [Discord](#discord).
2. Choose a Git repository and record the commit workers start from with `git rev-parse HEAD`. Choose a separate writable directory for worker checkouts, and add it to `projectRoots`.
3. Add `boardForumId` and a `swarm` section like the one below, list each launcher in `allowedUserIds`, and restart.
4. In a forum post, run `/diswarm task create` with an assignment that has an observable check. A launcher presses **Launch with review**. Approvers answer the workers' approval prompts in each worker's thread.

```json
{
  "guildId": "100000000000000001",
  "channelId": "100000000000000002",
  "sessionForumId": "100000000000000004",
  "allowedUserIds": ["100000000000000003"],
  "approverUserIds": ["100000000000000003"],
  "projectRoots": ["/srv/projects/date-parser", "/srv/agent-workers"],
  "boardForumId": "100000000000000004",
  "swarm": {
    "launcherUserIds": ["100000000000000003"],
    "repository": "/srv/projects/date-parser",
    "revision": "0123456789abcdef0123456789abcdef01234567",
    "workspaceRoot": "/srv/agent-workers",
    "maxWorkers": 1,
    "timeoutMinutes": 20
  }
}
```

Workers run on Codex unless `swarm.implementerProvider` is `"claude"`, which runs implementers and the reviewer above on Claude Code; this needs `harnesses.claudeSdk`. A host without Codex must also set `swarm.reviewProvider` to `"claude"`. The other worker settings, and the board's optional features such as shared notes, named Boards and direct messages, are in the [configuration reference](configuration.md#task-board). To stop launching, finish or cancel active workers, remove `swarm` and restart.

## Sharing files

Files that an agent names in a reply are uploaded from the session's working directory. To share from other directories, add them to `artifacts.roots`, which is separate from `projectRoots`. Anyone who can read the thread can download what is uploaded. Sharing reads files through Linux's `/proc/self/fd`, so it works only on Linux.

## Upgrading

1. Stop Diswarm and copy `stateDir`, as described under [Host](#host).
2. Replace the `diswarm` binary with the new release, or run `git pull` and `bun install --frozen-lockfile` in a source checkout.
3. Start Diswarm and check its log.

### Upgrading from Discordex

1. Stop and disable `discordex.service`.
2. Install the Diswarm service above with the same working directory and state directory.
3. If both `~/.local/state/discordex` and `~/.local/state/diswarm` exist, set `stateDir` to the one to keep. Otherwise Diswarm reuses the old directory.

`DISCORDEX_CONFIG` and `DISCORDEX_DISCORD_TOKEN` still work; the `DISWARM_` names take precedence. The first start renames the `/codex` command to `/diswarm`.

## Codex and Claude Code differences

The cards and commands are the same for both agents. These differences come from the agents themselves:

- **Who can message a session.** Every allowed person can message a Codex session. A Claude Code session runs under its owner's Claude account, so only the owner can message or approve it.
- **When a change applies.** A new approval mode or model applies to Codex from its next turn, and to Claude Code from its next step, even mid-turn.
- **Restarts.** Codex keeps working in its daemon while Diswarm restarts. A Claude Code turn stops, and continues by itself if `autoContinueAfterRestart` is on.
- **Sessions open in a terminal.** Diswarm can join a Codex session that a terminal also has open. A Claude Code session can be linked only once no terminal has it open.
- **Usage.** Codex reports your allowance at any time. Claude Code reports it once a session has answered, and also reports a cost estimate.

## Before you add more people

Run one real task end to end with a real approver and reviewer, apply the patch in a clean checkout, and confirm that an unrelated session was untouched. Then widen access in steps.
