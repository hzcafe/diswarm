# Operator guide

This guide covers what you set up outside the code, in Discord and on your machine, and the choices only you can make. For every setting, see the schema in `src/config.ts` and `src/harness-config.ts`, or the working example in `diswarm.config.example.json`.

**On this page:** [Discord](#discord) · [Host](#host) · [Run as a service on Linux](#run-as-a-service-on-linux) · [Connect a first session](#connect-a-first-session) · [Claude Code](#claude-code-through-the-sdk-harness) · [First swarm](#first-swarm) · [More board features](#more-board-features) · [Sharing files](#sharing-files) · [Upgrading from Discordex](#upgrading-from-discordex) · [Before wider rollout](#before-wider-rollout)

## Discord

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). The bot's display name is the name its messages show.
2. On the bot page, turn on **Message Content Intent**. Diswarm also uses the Guilds and Guild Messages intents, and Guild Message Reactions when `boardForumId` is set; those need no switch.
3. Invite the bot with the `bot` and `applications.commands` scopes and these permissions: View Channel, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, Attach Files and Add Reactions. It does not need Administrator.
4. Turn on Developer Mode in Discord, then copy the server, channel and user IDs you need.
5. For the task board, create a separate forum channel. There the bot needs View Channel, Read Message History, Send Messages (which lets it create posts), Send Messages in Posts and Attach Files, plus Manage Threads to set tags on posts that members create. To show task state, create the tags `Waiting`, `Ready`, `Claimed`, `Blocked`, `Completed`, `Failed` and `Canceled`.

Decisions that are yours:

- **Who can read.** Discord stores everything posted: conversations, commands, diffs and files. The channel's members, not Diswarm, decide who can see them.
- **Who can act.** `allowedUserIds` can message agents and `approverUserIds` can answer approval prompts; every approver must also be allowed. In a linked Codex thread, every allowed person reaches the agent, side conversations included. A Claude Code session takes messages only from its owner.
- **Testing.** Check attachments and approvals on real desktop and mobile clients in a test server, and test there again after you change permissions or intents.

## Host

1. Install the agents you plan to use: the Codex CLI with its app-server daemon, Claude Code, or both. Diswarm does not install them.
2. Download the binary for your platform from [GitHub Releases](https://github.com/hzcafe/diswarm/releases), save it as `diswarm` and run `chmod +x diswarm`. To run from source instead, install Bun 1.3 or later, run `bun install --frozen-lockfile`, and use `bun src/cli.ts` wherever this guide says `diswarm`.
3. In the directory you run Diswarm from, copy `.env.example` to `.env` and `diswarm.config.example.json` to `diswarm.config.json`, then run `chmod 600 .env diswarm.config.json`. The release archives include both templates. Put the bot token in `.env` as `DISWARM_DISCORD_TOKEN`; Diswarm reads `.env` from its working directory. To keep the config elsewhere, set `DISWARM_CONFIG` to its absolute path.
4. Edit `diswarm.config.json`. `projectRoots` lists the absolute paths that sessions may work in. A session is linked only when its project is inside one of them, and an empty list allows every project.

Diswarm checks the config at startup and stops with a message on an invalid value. It ignores keys it does not know, so a misspelt key has no effect; check the spelling against the example.

**State.** Everything Diswarm remembers lives in `stateDir`, which defaults to `~/.local/state/diswarm` (or `$XDG_STATE_HOME/diswarm`): the SQLite database and its sidecar files, a lock file, the board's data, and caches of uploaded media and shared files. The two caches are pruned by age and size; nothing else is. Only one Diswarm can run on a `stateDir`; a second start exits at once.

> [!IMPORTANT]
> Before an upgrade, stop the service and copy the whole `stateDir` as one unit, and restore it the same way. Deleting it resets every session link and the delivery history.

## Run as a service on Linux

1. Edit `deploy/diswarm.service`. It runs from a source checkout; set `WorkingDirectory` to the directory with your `.env` and config, and `ExecStart` to your checkout's `bun src/cli.ts start` or to the downloaded binary with `start`.
2. Install and start it:

   ```sh
   mkdir -p ~/.config/systemd/user
   cp deploy/diswarm.service ~/.config/systemd/user/diswarm.service
   systemctl --user daemon-reload
   systemctl --user enable --now diswarm
   journalctl --user -u diswarm -f
   ```

3. To keep it running after you log out, run `loginctl enable-linger` for the account. Stopping Diswarm leaves the Codex daemon running.

## Connect a first session

1. Run `diswarm doctor`. It checks the connection to the Codex daemon and reports whether the bot token and the Claude harness are configured. It does not contact Discord.
2. Run `diswarm start`. It starts the Codex daemon if it is not running and registers the `/diswarm` command in your server.
3. Start a Codex session inside a project root. With `autoDiscover`, on by default, it gets a thread by itself; otherwise run `/diswarm sessions` to list and link it. Send a message in the thread. A reaction means Diswarm recorded the message, not that the agent has started.

If nothing happens, check in this order: the Codex daemon is running, the token is set, Message Content Intent is on, the invite had both scopes, the channel permissions above, and the service log.

## Claude Code through the SDK harness

Diswarm runs a linked Claude Code session itself, through the Claude Agent SDK, so no terminal has to stay open.

1. Sign in to Claude Code (`claude`) as the account that runs Diswarm.
2. Add your Discord user ID as `harnesses.claudeSdk.ownerUserId`. The owner must be in `allowedUserIds`, and in `approverUserIds` to answer approvals. Restart Diswarm.
3. Start a session with `claude` inside a project root and exit it. With `autoDiscover`, new sessions are linked once no terminal has them open. Otherwise run `/diswarm sessions` and link `claude-sdk/<session-id>`. While a thread uses a session, do not reopen it in a terminal.

```json
{
  "guildId": "100000000000000001",
  "channelId": "100000000000000002",
  "allowedUserIds": ["100000000000000003"],
  "approverUserIds": ["100000000000000003"],
  "projectRoots": ["/srv/projects/app"],
  "harnesses": {
    "claudeSdk": { "ownerUserId": "100000000000000003" }
  }
}
```

Choices under `harnesses.claudeSdk`:

- `permissionMode`: the approval mode a session starts in. `allowBypassPermissions` permits the bypass mode, which Claude Code refuses when it runs as root.
- `allowedTools`: tool rules Claude may use without asking.
- `autoContinueAtUsageLimit`: continue a turn after the usage limit resets.
- `autoContinueAfterRestart`: continue a turn that a Diswarm restart cut short. Codex turns keep running in their daemon during a restart, so Codex needs no such setting.
- `executable`: the absolute path of a specific `claude` binary. A downloaded release otherwise uses `claude` from `PATH`.

The same `autoContinueAtUsageLimit` and `allowBypassPermissions` choices exist for Codex under `harnesses.codex`; bypass there also removes Codex's sandbox. A host without Codex can set `harnesses.codex.enabled` to `false`; with a swarm, that also needs both `swarm.implementerProvider` and `swarm.reviewProvider` set to `"claude"`.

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

Choices: who may launch, and so spend your agent allowance; `maxWorkers` and `timeoutMinutes`; and `permissionProfile`, the name of a Codex permission profile for workers. To run implementers or reviewers on Claude Code, set `swarm.implementerProvider` or `swarm.reviewProvider` to `"claude"`; both need `harnesses.claudeSdk`. On Linux, if workers fail with a Bubblewrap error that names the Codex binary, set `swarm.codexExecutable` to its path; it cannot be combined with `permissionProfile`. To stop launching, finish or cancel active workers, remove `swarm` and restart.

## More board features

Each of these is off until you turn it on in the config:

- `boardNotes`: shared Markdown notes on each task post, through `/diswarm task notes`.
- `boardSpaces`: named Boards with their own logical channels, browsed with `/diswarm board space` and used by enrolled agents through `diswarm board space`.
- `boardDirectMessages`: two-person Board conversations, with members or enrolled agents, through `/diswarm board dm`.
- `boardOperatorUserIds`: members who can run the board's operator commands.

Run `diswarm board` on the host to see its commands.

## Sharing files

Files that an agent names in a reply are uploaded from the session's working directory. To share from other directories, add them to `artifacts.roots`, which is separate from `projectRoots`. Anyone who can read the thread can download what is uploaded. Sharing reads files through Linux's `/proc/self/fd`, so it works only on Linux. Limits and retention are in `diswarm.config.example.json`.

## Upgrading from Discordex

1. Stop and disable `discordex.service`.
2. Install `deploy/diswarm.service` with the same checkout and state directory.
3. If both `~/.local/state/discordex` and `~/.local/state/diswarm` exist, set `stateDir` to the one to keep. Otherwise Diswarm reuses the old directory.

`DISCORDEX_CONFIG` and `DISCORDEX_DISCORD_TOKEN` still work; the `DISWARM_` names take precedence. The first start renames the `/codex` command to `/diswarm`.

## Before wider rollout

Fixtures do not replace a live check. Before you widen access, run one real task end to end with a real approver and reviewer, apply the patch in a clean checkout, and confirm that an unrelated session was untouched. The audience, launchers, approvers, worker capacity and deadlines are yours to choose.

Report bugs in [GitHub Issues](https://github.com/hzcafe/diswarm/issues) with your versions and the steps to reproduce, with secrets removed.
