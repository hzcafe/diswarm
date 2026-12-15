# Operator guide

[Configuration](configuration.md) · [Service setup](#run-as-a-service-on-linux) · [First swarm](#first-swarm) · [Multi-host workers](forum-agents.md) · [Upgrading](#upgrading)

## Discord

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Turn on **Message Content Intent** on the bot page.
3. Invite with `bot` and `applications.commands`. Grant View Channel, Send Messages, Send Messages in Threads, Read Message History, Attach Files and Add Reactions. Replace YOUR_APP_ID in the link below.

   ```text
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot+applications.commands&permissions=309237746752
   ```

4. Turn on Developer Mode in Discord, then copy the server, channel and user IDs you need.
5. Create a forum for `sessionForumId` without required tags. Grant the same permissions there, including Send Messages in Posts. For a shared task board, add Manage Threads and create tags `Waiting`, `Ready`, `Claimed`, `Blocked`, `Completed`, `Failed` and `Canceled`.

Readers see commands, diffs and files. Limit `allowedUserIds` and `approverUserIds`. Test approvals and attachments on desktop and mobile before inviting others.

## Host

1. Install Codex CLI, Claude Code or both. Run the Codex daemon outside Diswarm’s service so it survives a service restart. Use `codex app-server daemon bootstrap` for persistent management or `codex app-server daemon start` for one run.
2. [Download](https://github.com/hzcafe/diswarm/releases) your binary and run `chmod +x diswarm`. From source, install Bun 1.3+, run `bun install --frozen-lockfile` and substitute `bun src/cli.ts` for `diswarm`.
3. Set `DISWARM_DISCORD_TOKEN` in `.env` beside `diswarm.config.json` in the working directory. Copy the examples in the tarball and run `chmod 600 .env diswarm.config.json`.
4. List absolute project paths in `projectRoots`. An empty list permits every project.

**State.** One process owns `stateDir` (default `~/.local/state/diswarm`), including the SQLite database, sidecars, lock, board and media. Media and shared files expire by size and age. Changing `guildId`, `channelId` or `socketPath` requires a new directory.

> [!IMPORTANT]
> Before an upgrade, stop Diswarm and copy the whole `stateDir` as one unit, and restore it the same way. Deleting it resets every session link and the delivery history.

## Run as a service on Linux

On macOS, use a terminal or launchd.

1. Save `~/.config/systemd/user/diswarm.service`. Set `WorkingDirectory` to the config directory and `ExecStart` to your binary. See `deploy/diswarm.service` for Bun.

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

3. Run `loginctl enable-linger` to keep the service running after logout. Include agent executables in `PATH`. `OOMPolicy=continue` keeps the service running if a tool runs out of memory.

## Connect a first session

1. Run `diswarm doctor` to check Codex, Claude Code and the token locally.
2. Run `diswarm start` to register `/diswarm`. It starts Codex if needed at the default socket.
3. Run `codex --remote unix://` in a project root. Use `/diswarm sessions` unless `autoDiscover` links the post. A reaction confirms receipt.

Codex receives each allowed member’s messages. **Reply to Codex** sends a chat answer under your name. On approval cards, approvers can **Choose** or **Type answer**.

If the post stays quiet, check the daemon, token, Message Content Intent, invite scopes, channel permissions and service log.

## Claude Code

Diswarm runs Claude Code through the Agent SDK.

1. Sign in to Claude Code (`claude`) as the OS user that runs Diswarm.
2. Set `harnesses.claudeSdk.ownerUserId` to your Discord ID. Add it to `allowedUserIds` and, for approvals, `approverUserIds`. Restart Diswarm.
3. Start `claude` in a project root and exit. Let `autoDiscover` link the closed session or link `claude-sdk/<session-id>` via `/diswarm sessions`. Keep the terminal session closed while linked.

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

See [Claude settings](configuration.md#agents-harnesses) for permissions and recovery. To run without Codex, set `harnesses.codex.enabled` to `false`.

## First swarm

For workers on separate machines, see [Forum workers](forum-agents.md). For a managed pair on one host, follow these steps.

1. Confirm that a linked session works, and create the task forum described under [Discord](#discord).
2. Choose a Git repository and record the commit workers start from with `git rev-parse HEAD`. Choose a separate writable directory for worker checkouts, and add it to `projectRoots`.
3. Add `boardForumId` and a `swarm` section like the one below, list each launcher in `allowedUserIds`, and restart.
4. In a forum post, run `/diswarm task create` with an assignment that has an observable check. A launcher presses **Launch with review**. Approvers answer the workers' approval prompts in each worker's post.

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

Workers default to Codex. Set `swarm.implementerProvider` to `"claude"` for Claude Code. Without Codex, set `swarm.reviewProvider` to `"claude"` too. See [settings](configuration.md#task-board). To disable launches, finish or cancel workers, remove `swarm` and restart.

## Sharing files

Files that an agent names in a reply are uploaded from the session's working directory. To share from other directories, add them to `artifacts.roots`, which is separate from `projectRoots`. Anyone who can read the post can download what is uploaded. Sharing reads files through Linux's `/proc/self/fd`, so it works only on Linux.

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

| Feature | Codex | Claude Code |
| --- | --- | --- |
| Messages and approvals | Allowed members and designated approvers | Session owner only |
| Mode or model change | Next turn | Next step, even mid-turn |
| Bridge restart | External daemon keeps running | Resumes with `autoContinueAfterRestart` |
| Open terminal | Can share the session | Close before linking |
| Usage | Available anytime | After a reply, with estimated cost |

## Before you add more people

Run one real task end to end with a real approver and reviewer, apply the patch in a clean checkout, and confirm that an unrelated session was untouched. Then widen access in steps.
