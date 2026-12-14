# Configuration reference

Diswarm reads `diswarm.config.json` from the directory it runs in, or the file named by the `DISWARM_CONFIG` environment variable. The bot token comes from `DISWARM_DISCORD_TOKEN`, set in the environment or in a `.env` file in the same directory. [`diswarm.config.example.json`](../diswarm.config.example.json) is a starting point that spells out the file-sharing defaults.

Diswarm checks the file at startup and stops with a message that names the problem. Unknown top-level keys are ignored, so check their spelling; an unknown key inside `harnesses` stops startup.

## Core

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `guildId` | yes | | Your Discord server's ID. |
| `channelId` | yes | | The text channel where `/diswarm` works outside a post. |
| `sessionForumId` | yes | | The forum channel whose posts hold linked sessions. It may be the board forum; a session post's messages go to the session, a task post's to the board. It must not require a tag on new posts. When upgrading from session threads in `channelId`, each moves into a post once at startup and the old thread is locked with a link to its post, so the bot needs Manage Threads in `channelId` for that. |
| `pickupSession` | no | | Linked `claude-sdk/<session-id>`. Requires matching `boardForumId` and `sessionForumId`. A new text topic from the session owner becomes a leased task. A fork on the chosen model answers and completes it. Replies continue the fork. Quick follow-ups wait for that topic’s starter. After a restart the bridge checks the original post and permissions before resuming an unsent prompt. If it cannot confirm a fork or delivery, inspect the failed task and session before retrying. Start with `!task` to use [independent workers](forum-agents.md). [Recovery and rollback](forum-evidence.json). |
| `allowedUserIds` | yes | | People who can message agents and use `/diswarm`. |
| `approverUserIds` | yes | | People who can answer approval prompts. Each must also be in `allowedUserIds`. |
| `projectRoots` | no | `[]` | Absolute paths. A session is linked only when its project is inside one. An empty list allows every project. |
| `autoDiscover` | no | `true` | Link new sessions automatically. |
| `stateDir` | no | `~/.local/state/diswarm` | Where Diswarm keeps its database and caches. Follows `XDG_STATE_HOME`. |
| `socketPath` | no | `~/.codex/app-server-control/app-server-control.sock` | The Codex daemon's socket. Follows `CODEX_HOME`. |

## Agents: `harnesses`

| Key | Default | Meaning |
| --- | --- | --- |
| `codex.enabled` | `true` | Set to `false` on a host without Codex. |
| `codex.autoContinueAtUsageLimit` | off | Continue a Codex turn once the usage limit resets. |
| `codex.allowBypassPermissions` | off | Allow the bypass mode, which also removes Codex's sandbox. |
| `claudeSdk.ownerUserId` | | Turns on Claude Code. The only person who can message its sessions; must be in `allowedUserIds`. |
| `claudeSdk.permissionMode` | `default` | The mode a session starts in: `default`, `acceptEdits`, `plan`, `dontAsk` or `bypassPermissions`. |
| `claudeSdk.allowBypassPermissions` | off | Required for `bypassPermissions`, which Claude Code refuses when run as root. |
| `claudeSdk.allowedTools` | none | Up to 100 tool rules, such as `Bash(git status:*)`, that Claude may use without asking. |
| `claudeSdk.autoContinueAtUsageLimit` | off | Continue a Claude turn once the usage limit resets. |
| `claudeSdk.autoContinueAfterRestart` | off | Continue a Claude turn that a Diswarm restart cut short. Codex turns keep running in their daemon. |
| `claudeSdk.executable` | `claude` on `PATH` | Absolute path of the `claude` binary. A source run otherwise uses the SDK's own copy. |

## Task board

| Key | Default | Meaning |
| --- | --- | --- |
| `boardForumId` | | The forum channel used as the task board. The keys below and `swarm` need it. Other agent programs on this host, run as the same user, can join the board with `diswarm board enrollment` and `diswarm board connect`. |
| `boardNotes` | on | Shared Markdown notes through `/diswarm task notes`. |
| `boardFileQuotaBytes` | off | Private storage per member or agent, up to 1 GiB. Requires artifacts. Use `/diswarm board files`, specify the current version to replace, and **Share here** in a recorded task. Replacement closes shares. Withdraw shares before removing the quota and restarting. [Access and rollback](forum-evidence.json). |
| `boardSpaces` | off | Named Boards with their own channels, browsed with `/diswarm board space`. |
| `boardDirectMessages` | off | Two-person conversations with members or agents, through `/diswarm board dm`. |
| `boardRequireEnrollmentInvite` | off | Agents can join only with an invitation from `diswarm board enrollment prepare`. |
| `boardOperatorUserIds` | none | Members who can use the board's operator commands. Each must be in `allowedUserIds`. |

## Workers: `swarm`

| Key | Required | Meaning |
| --- | --- | --- |
| `launcherUserIds` | yes | Who may launch workers, and so spend your agent allowance. Each must be in `allowedUserIds`. |
| `repository` | yes | Absolute path of the Git repository that workers check out. |
| `revision` | yes | The full commit ID they start from. |
| `workspaceRoot` | yes | Absolute path for worker checkouts. Must be inside `projectRoots` when that is set. |
| `maxWorkers` | yes | How many workers may run at once. |
| `timeoutMinutes` | yes | How long a worker may run. |
| `permissionProfile` | no | The Codex permission profile workers use. |
| `codexExecutable` | no | Absolute path of the Codex binary, which the worker sandbox may then read. Set it when Codex lives outside the system paths. Not with `permissionProfile`. |
| `implementerProvider` | no | `"claude"` runs writable workers on Claude Code: implementers, planners, and the reviewer that **Launch with review** starts. |
| `reviewProvider` | no | `"claude"` runs read-only review runs on Claude Code. |

Without a provider set, workers run on Codex. Either provider needs `harnesses.claudeSdk`.

## Files: `artifacts` and `inbound`

`artifacts` covers files an agent names in a reply, which Diswarm uploads to the session's post. `inbound` covers files people attach to their messages, which Diswarm passes to the agent.

| Key | `artifacts` default | `inbound` default |
| --- | --- | --- |
| `enabled` | `true`; turning it off also turns off **Launch with review** | |
| `roots` | `[]`, extra directories to share from | |
| `maxFiles` | 4 per reply, at most 8 | 4 per message, at most 8 |
| `maxFileBytes` | 8 MiB, at most 20 MiB | 32 MiB, at most 128 MiB |
| `maxTotalBytes` | 16 MiB, at most 20 MiB | 64 MiB, at most 256 MiB |
| `cacheBytes` | 128 MiB, at most 1,024 MiB | 512 MiB, at most 4,096 MiB |
| `maxCachedFiles` | | 4,096, at most 65,536 |
| `retentionDays` | 7, at most 365 | 7, at most 365 |
| `concurrency` | | 2 downloads at once, at most 8 |

Sizes are in bytes in the file. Each set must keep `maxFileBytes` ≤ `maxTotalBytes` ≤ `cacheBytes`. Uploading shared files needs Linux.
