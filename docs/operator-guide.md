# Operator guide

This guide lists what you do outside the code: steps in Discord and on the host, and choices only you can make. Settings are not explained here. The schema is `src/config.ts` and `src/harness-config.ts`, and `diswarm.config.example.json` shows a working file. `readConfig` rejects invalid values at startup with a message that names the key. In Discord, the `/diswarm` command list shows every command.

## Discord

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Set the bot's display name to what you want on its messages.
2. On the bot page, enable **Message Content Intent**. Diswarm also requests the Guilds and Guild Messages intents, and Guild Message Reactions when `boardForumId` is set. Only Message Content needs a portal switch.
3. Invite the bot with the `bot` and `applications.commands` scopes and these channel permissions: View Channel, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, Attach Files and Add Reactions. Administrator is not needed.
4. In Discord, turn on Developer Mode, then copy the server, channel and user IDs you need.
5. For the task board, create a separate forum channel. Give the bot view, read history, send in posts and attach files. To show task state, create the tags `Waiting`, `Ready`, `Claimed`, `Blocked`, `Completed`, `Failed` and `Canceled`, and let the bot apply them.

Decisions that are yours:

- Channel membership decides who can read exported conversations, commands and diffs, because Discord stores them. Discord, not the bot's allowlists, controls visibility.
- `allowedUserIds` lists people who can send instructions. `approverUserIds` lists people who can answer approval prompts. Every approver must also be in `allowedUserIds`. Every person in a linked thread who is in `allowedUserIds` reaches the agent, including side discussion.
- Files uploaded to a thread are visible to everyone who can read it.
- Use a test server with real desktop and mobile clients to check attachments and approvals. A fixture cannot show that.
- After you change Discord permissions or intents, test in a spare server before relying on them.

## Host

1. Install the Codex daemon yourself. The bridge does not install it. Run `codex app-server daemon start`. The supported Codex version is stated in the README.
2. Get the binary for your platform from [GitHub Releases](https://github.com/hzcafe/diswarm/releases), save it as `diswarm` and run `chmod +x diswarm`. For a source install, use Bun 1.3 or later, `bun install --frozen-lockfile`, and replace `diswarm` below with `bun src/cli.ts`.
3. Copy `.env.example` to `.env` and `diswarm.config.example.json` to `diswarm.config.json` in the working directory. Run `chmod 600 .env diswarm.config.json`. Put the bot token in `DISWARM_DISCORD_TOKEN`. To keep the config elsewhere, set `DISWARM_CONFIG` to its absolute path.
4. Edit `diswarm.config.json`. Use absolute paths in `projectRoots`. A session is eligible only when its project is inside a root.

Before every release or upgrade, stop the service and copy the whole `stateDir` as one unit: the SQLite files, their sidecars, the lock file and the Board directory. Restore them together. Nothing prunes this directory. Deleting it resets session links and delivery history, so do that only on purpose. A second start on the same `stateDir` exits at once.

## Run as a service on Linux

1. Edit `deploy/diswarm.service` so `WorkingDirectory` and `ExecStart` match your checkout or binary.
2. Install and start it:

   ```sh
   mkdir -p ~/.config/systemd/user
   cp deploy/diswarm.service ~/.config/systemd/user/diswarm.service
   systemctl --user daemon-reload
   systemctl --user enable --now diswarm
   journalctl --user -u diswarm -f
   ```

3. If it must run after you log out, run `loginctl enable-linger` for the account. Stopping Diswarm leaves the Codex daemon running.

## Connect a first session

1. Run `diswarm doctor`. It checks the Codex daemon and reports whether the token and Claude harness are configured. It does not test Discord.
2. Run `diswarm start`. It registers `/diswarm` in your server.
3. Keep a Codex session running in a configured project, or run `/diswarm sessions` to list and link one. Send a message in its thread. A reaction means the message was recorded, not that work began.

If nothing happens, check in this order: the daemon is running, the token is set, Message Content Intent is on, the invite had both scopes, the channel permissions above, and the service log.

## Claude Code through the SDK harness

1. Sign in to Claude Code (`claude`) as the OS account that runs the bridge.
2. Add your own Discord ID under `harnesses.claudeSdk.ownerUserId`. The owner must be in `allowedUserIds`, and in `approverUserIds` if they should decide approvals. Restart.
3. Start the session once with `claude` inside a project root, then exit it. Run `/diswarm sessions` and link `claude-sdk/<session-id>`. Do not reopen a linked session in a terminal while its thread is in use.

Choices: whether to set `autoContinueAtUsageLimit`, whether to set `autoContinueAfterRestart` (a Claude turn ends when the bridge restarts, and this asks the session to continue it; Codex turns carry on in the daemon by themselves), which `permissionMode` to start in, whether to allow `bypassPermissions` (Claude Code refuses it when the bridge runs as root), and an absolute `executable` if you want a specific `claude` binary. A compiled release uses `claude` from `PATH`. A Claude-only host can set `harnesses.codex.enabled` to `false`. With a `swarm`, that also needs `swarm.implementerProvider` and `swarm.reviewProvider` set to `"claude"`, so that no worker runs on Codex. For Codex sessions, the same choices of `autoContinueAtUsageLimit` and `allowBypassPermissions` sit under `harnesses.codex`. Bypass on Codex removes the sandbox as well as the approval requests. Keys are defined in `src/harness-config.ts`.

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

## First swarm

1. Complete the steps above and confirm a linked session works.
2. Make a forum as described under Discord.
3. Choose a Git repository and record `git rev-parse HEAD`. Commit what the worker should see. Choose a separate writable directory for worker checkouts, and add it to `projectRoots`.
4. Add `boardForumId` and a `swarm` object, put each launcher in `allowedUserIds`, and restart. The example below is complete and also shows the required fields.
5. In a forum post, run `/diswarm task create` with an assignment that has an observable check. Press **Launch with review** as a launcher. Approvers answer approval prompts in the worker's session thread.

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

Choices: who may launch and so incur cost, `maxWorkers`, `timeoutMinutes`, and which permission profile workers use. On Linux, if the Codex daemon lives outside the standard directories and workers fail with a Bubblewrap error naming it, set `swarm.codexExecutable`. To run writable workers on Claude, set `swarm.implementerProvider` to `"claude"`. To run read-only workers on Claude, set `swarm.reviewProvider` to `"claude"`. Both need `harnesses.claudeSdk`. To turn launching off, finish or cancel active workers, remove `swarm` and restart.

## Private Board files

With `boardForumId` and artifacts enabled, set `boardFileQuotaBytes` to a per-member and per-agent allowance, for example `33554432`. Each file also fits `artifacts.maxFileBytes`. Data lives in the local registry.

Open `/diswarm board files`. Supply a file and optional path such as `logs/run.txt`. To overwrite, specify its current version in `replace`. In a recorded task use **Share here** and **Shared here**. Replacement closes shares. Linked workers use `diswarm board files` with `--credential-file`. See [commands, access and rollback](forum-evidence.json).

To disable, remove the quota and restart. Files and shares persist. Withdraw shares first to prevent reuse.

## Upgrading from Discordex

1. Stop and disable `discordex.service`.
2. Adopt `deploy/diswarm.service` with the same checkout and state directory.
3. If both the old and new default state directories exist, set `stateDir` explicitly. Otherwise the bridge reuses the old one.

`DISCORDEX_CONFIG` and `DISCORDEX_DISCORD_TOKEN` still work, and `DISWARM_*` takes precedence. The first login renames the `/codex` command to `/diswarm`.

## Sharing files

Files named in a reply are uploaded from the session's working directory. To share from other directories, add them to `artifacts.roots`. This is separate from `projectRoots`. Anyone who can read the thread can download what you upload. The reader needs Linux `/proc/self/fd`. Limits and retention are in `diswarm.config.example.json` and `src/config.ts`.

## Before wider rollout

Fixtures do not replace a live check. Before you widen access, run one real forum task end to end with a real approver and reviewer, download the patch in a clean checkout, and confirm an unrelated session was untouched. Choose the audience, launchers, approvers, worker capacity and deadline yourself. Report bugs on [GitHub Issues](https://github.com/hzcafe/diswarm/issues) with versions and steps, with secrets removed.
