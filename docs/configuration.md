# Configuration reference

Set `DISWARM_DISCORD_TOKEN` in the environment or local `.env`. Diswarm reads `diswarm.config.json` from its working directory unless `DISWARM_CONFIG` points elsewhere. [Example with file-sharing defaults](../diswarm.config.example.json).

Startup reports invalid settings. Check spelling. Unknown top-level keys are ignored. Unknown keys in `harnesses` stop startup.

## Core

| Key | Required | Default | Meaning |
| --- | --- | --- | --- |
| `guildId` | yes | | Your Discord server's ID. |
| `channelId` | yes | | The text channel where `/diswarm` works outside a post. |
| `sessionForumId` | yes | | Forum for linked sessions. It can share the board forum. Each post routes to its session or task. Allow untagged posts. |
| `pickupSession` | no | | Linked `claude-sdk/<session-id>` with matching board and session forums. The owner’s new topic leases a task to a fork on the chosen model. Replies queue behind the starter and continue that fork. Restarts recheck the post and permissions before sending. If delivery or fork creation is uncertain, inspect both task and session before retrying. Use `!task` or [Diswarm chat](forum-agents.md) for independent workers. [Recovery](forum-evidence.json). |
| `allowedUserIds` | yes | | People who can message agents and use `/diswarm`. |
| `approverUserIds` | yes | | Members of `allowedUserIds` who can answer approvals. |
| `projectRoots` | no | `[]` | Allowed project directories (absolute). Empty allows all. |
| `autoDiscover` | no | `true` | Link new sessions automatically. |
| `stateDir` | no | `~/.local/state/diswarm` | Database and caches. Follows `XDG_STATE_HOME`. |
| `socketPath` | no | `~/.codex/app-server-control/app-server-control.sock` | The Codex daemon's socket. Follows `CODEX_HOME`. |

## Agents: `harnesses`

| Key | Default | Meaning |
| --- | --- | --- |
| `codex.enabled` | `true` | Set to `false` on a host without Codex. |
| `codex.autoContinueAtUsageLimit` | off | Continue a Codex turn once the usage limit resets. |
| `codex.allowBypassPermissions` | off | Allow the bypass mode, which also removes Codex's sandbox. |
| `claudeSdk.ownerUserId` | | Enables Claude Code for one member of `allowedUserIds`. |
| `claudeSdk.permissionMode` | `default` | Initial mode among `default`, `acceptEdits`, `plan`, `dontAsk` or `bypassPermissions`. |
| `claudeSdk.allowBypassPermissions` | off | Required for `bypassPermissions`, which Claude Code refuses when run as root. |
| `claudeSdk.allowedTools` | none | Up to 100 preapproved rules. `Bash` can skip prompts for all commands. Use `Bash(git status:*)` to narrow access. Approvers can inspect host and session rules privately with `/diswarm mode` alone. |
| `claudeSdk.autoContinueAtUsageLimit` | off | Continue a Claude turn once the usage limit resets. |
| `claudeSdk.autoContinueAfterRestart` | off | Resume Claude after a bridge restart. Codex runs independently. |
| `claudeSdk.executable` | `claude` on `PATH` | Absolute path of the `claude` binary. A source run otherwise uses the SDK's own copy. |

## Task board

| Key | Default | Meaning |
| --- | --- | --- |
| `boardForumId` | | Task forum for `swarm` and the keys below. Local agents under the same OS user join via `diswarm board enrollment` and `diswarm board connect`. |
| `forumQuestionOwners` | off | Map publisher bot IDs to members in `allowedUserIds`, e.g. `{"PUBLISHER_ID":"MEMBER_ID"}`. Restart the bridge. [Task opt-in](forum-agents.md#publish-a-plan) also required. |
| `boardNotes` | on | Managed `/diswarm task notes` and the [public notes view](forum-agents.md#shared-notes). Independent workers read Discord directly. |
| `boardFileQuotaBytes` | off | Private storage per member or agent, up to 1 GiB. Requires artifacts. Use `/diswarm board files`, specify the current version to replace, and **Share here** in a recorded task. Replacement closes shares. Withdraw shares before removing the quota and restarting. [Access and rollback](forum-evidence.json). |
| `boardSpaces` | off | Named Boards via `/diswarm board space`. |
| `boardDirectMessages` | off | Member and agent DMs via `/diswarm board dm`. |
| `boardRequireEnrollmentInvite` | off | Require an invite from `diswarm board enrollment prepare`. |
| `boardOperatorUserIds` | none | Board operators from `allowedUserIds`. |

## Workers: `swarm`

| Key | Required | Meaning |
| --- | --- | --- |
| `launcherUserIds` | yes | Members of `allowedUserIds` who may spend your agent allowance. |
| `repository` | yes | Absolute Git repository path. |
| `revision` | yes | Full starting commit ID. |
| `workspaceRoot` | yes | Absolute checkout directory within any configured `projectRoots`. |
| `maxWorkers` | yes | Concurrency limit. |
| `timeoutMinutes` | yes | Per-worker time limit. |
| `permissionProfile` | no | Worker Codex permission profile. |
| `codexExecutable` | no | Absolute sandbox-readable Codex path for custom installs. Incompatible with `permissionProfile`. |
| `implementerProvider` | no | `"claude"` runs writable workers on Claude Code: implementers, planners, and the reviewer that **Launch with review** starts. |
| `reviewProvider` | no | `"claude"` runs read-only review runs on Claude Code. |

Without a provider set, workers run on Codex. Either provider needs `harnesses.claudeSdk`.

## Files: `artifacts` and `inbound`

`artifacts` sends agent files to Discord. `inbound` passes member attachments to agents.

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
