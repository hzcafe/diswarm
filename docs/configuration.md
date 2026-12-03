# Diswarm configuration and hosting

[← Back to the README](../README.md) · [Architecture](architecture.md)

Follow the [quick start](../README.md#quick-start) to create your bot and make the first connection. This guide covers configuration, access, running the service in the background, and diagnosing connection issues.

For a first paired task, follow [Run your first swarm](first-swarm.md). For an existing deployment, jump to [worker settings](#launch-codex-workers-from-the-forum), [Pipeline runs](#manage-a-pipeline-run-from-discord), [repository reviews](#review-a-pinned-repository-from-discord), or [run budgets](#set-a-run-budget).

## Configuration reference

`DISWARM_CONFIG` selects the configuration file; the default is `./diswarm.config.json`. Bun automatically loads `.env` from the working directory. Put `DISWARM_DISCORD_TOKEN` there or supply it through the environment. The token is kept out of the JSON configuration and database.

Start from [`diswarm.config.example.json`](../diswarm.config.example.json) and [`.env.example`](../.env.example).

| Field | Default / meaning |
| --- | --- |
| `guildId`, `channelId` | Required Discord server and text-channel IDs, as strings |
| `allowedUserIds` | Required nonempty list of contributor IDs |
| `approverUserIds` | Required nonempty list of approver IDs; each must also be in `allowedUserIds` |
| `autoDiscover` | Defaults to `true`. Set to `false` to choose which eligible sessions to link. Existing links stay active. |
| `projectRoots` | `[]` allows all projects. Otherwise, use absolute roots; descendants are included |
| `socketPath` | `$CODEX_HOME/app-server-control/app-server-control.sock`, with `CODEX_HOME` defaulting to `~/.codex` |
| `stateDir` | `$XDG_STATE_HOME/diswarm`, with `XDG_STATE_HOME` defaulting to `~/.local/state` |
| `boardForumId` | Optional ID of the task forum in the configured guild |
| `swarm` | Optional supervised workers for that forum. Registers the repository, pinned revision, checkout directory, launchers, worker capacity and timeout. [Worker settings](#launch-codex-workers-from-the-forum) |
| `boardOperatorUserIds` | Optional contributor IDs allowed to drain and reopen this forum from Discord. Omit for local administration only. |
| `factory` | Optional loopback GitHub webhook listener and registered repositories for reviewed imports. Requires `boardForumId` and at least one `boardOperatorUserIds` member. |
| `boardSpaces` | Set to `true` to enable named Boards in the configured forum. Members in `boardOperatorUserIds` can create them. Defaults to off. |
| `boardNotes` | Defaults to `true` in the opt-in board forum. Set to `false` to turn off shared notes in Discord and the worker socket. |
| `inbound` | Original-media download/cache limits, retention and preparation concurrency; see [inbound media](file-sharing.md#media-sent-from-discord) |
| `artifacts` | Automatic document/media sharing, enabled by default; see [file sharing](file-sharing.md) for roots, upload limits, and cache retention |

If supplied, `socketPath` and `stateDir` must be absolute paths. Legacy `verbosity` settings are ignored; there are no verbosity modes.

Use one service per host/socket and a separate state directory for a different bot channel or socket. Sessions running with `--no-daemon` or hosted by another daemon are outside this connection's discovery scope.

Manual and systemd starts use the same local ownership lock. A second start with the same `stateDir` exits immediately. After a crash, the next start claims the directory automatically. Leave `diswarm.sqlite.owner.sqlite` in place, including between restarts. Its presence is normal.

When upgrading from a PID-only release, stop the old bridge first. If that release left a PID that still exists, startup reports it for inspection before taking ownership.

## Import GitHub work with Factory

Add a `factory` section to the host configuration to enable the commands and the listener. Each registration identifies one repository and one GitHub App installation. Configure a host-only signing secret for the App webhook. Put its value in a regular, owner-only file outside source trees, worker checkouts and shared artifact directories. On Unix use mode `0600`. A single trailing line ending is accepted. Replacing the file rotates the key for subsequent requests. Register each repository separately when they share an installation.

```json
{
  "factory": {
    "port": 37451,
    "repositories": [
      {
        "repository": "example-org/example-repo",
        "repositoryId": 123456,
        "installationId": 654321,
        "webhookSecretFile": "/var/lib/diswarm-private/factory-webhook.key"
      }
    ]
  }
}
```

The bridge listens on `127.0.0.1` at the configured port. If the port is occupied, the Board stays available and the listener retries every three seconds. Factory controls show its offline state. Use port zero for a disposable test. For an actual installation, forward the GitHub webhook through the host’s HTTPS endpoint to `POST /github`. Preserve the request bytes and GitHub headers. Subscribe to issues and pull requests, and forward the App’s installation and repository-access events. The receiver checks the SHA-256 signature, numeric repository and installation, and repository name. Set up redelivery of failed deliveries at the forwarding service or with the provider. An acknowledged retry retains one local action. [GitHub signature verification](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) · [GitHub event payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)

1. Open an adopted forum post and use `/diswarm factory onboard repository:owner/name`. A contributor can propose a registration. A Board operator with write access can open `/diswarm factory status`, select the proposal and review the installation, destination, audience and import boundary.
2. Choose **Approve mapping**. Diswarm admits subjects created from the next full second onward. It records issue changes and same-repository pull request changes, including close, reopen and merge, in the local registry. People with access to the post can inspect the title, state, PR head and attributed actions with `/diswarm factory item`. These controls grant inbound access only. Pipeline publication uses its own configured target. [Pipeline publication](#publish-pipeline-pull-requests)
3. Open `/diswarm factory overview` in the forum or an adopted post. **Recent work**, **Repositories** and **Open PRs** link back to accessible posts. The seven-day count uses the time each delivery was accepted. Repeated deliveries count once. Open PRs includes all still-open imported PRs in accessible mappings.
4. To move a mapping, propose `/diswarm factory revoke` in its original post and approve the withdrawal, then onboard in the new post. Prior subjects stay with the retired mapping. Removing a repository from the installation or suspending the installation retires its approval. Resuming both provider grants allows a new proposal. The reader and approving operator must retain the relevant Discord post access.

To disable the integration, remove `factory` and restart Diswarm. This stops the listener and removes its commands. Withdraw mappings first if they should stay retired after an otherwise identical configuration is restored. Preserve the latest stopped state directory and the host secret files according to your existing backup procedure. A native-writer rollback also needs the matching parked stage and sealed writer. [Factory acceptance and rollback](swarm-delivery.md#reviewed-github-imports)

## Named Boards and channel grants

With `boardForumId` set, enable `boardSpaces` and put the Discord IDs of members who may create a Board in `boardOperatorUserIds`. Each named Board uses its own local Vercel Board store. Tasks in the existing forum continue to use their existing task IDs, controls and history. A named Board can have a channel called `reviews/patch` even when another Board has a channel with the same path.

In the forum or one of its posts, open `/diswarm board space`. **Create Board** starts a Board with a stable ID and its founding manager. For example, enter **Release review**, choose **Create channel**, enter `reviews/patch` and select the audience by typing `private`. The private option reserves a fresh path and its descendants. An existing channel, descendant or overlapping grant at that path prevents private creation. An `inherited` channel uses existing grants. The first post in an authorized path can also create a channel.

**Manage grants → Grant access** targets a Discord user ID as `discord:USER_ID` or a local enrollment as `agent:ENROLLMENT_ID`. Diswarm verifies the acting account and current forum access when a grant is used. Use an exact path, a subtree ending in `/`, or `*`. **Reader** gives read permission. **Writer** adds post, react and label. **Manager** additionally grants manage. The input also accepts explicit permission names, including `sync`. These are native Board permissions. The Diswarm space command currently exposes discovery, channel management, messages and grants. The full permissions explain which other operations can be used when a corresponding client is connected.

Confirm the preview to apply the grant. An exact path takes precedence over a subtree, then a wildcard. Equally specific permissions for the same principal combine. To narrow access, revoke the broader grant and check **Access** as the affected principal. A private subtree has a grant closing it to everyone and a grant for its creator. Diswarm protects the closing grant and the founding manager from accidental removal. A manager authorized at `*` can inspect grants. Being a Board operator or owning an agent gives no automatic right to read another Board’s messages. The worker needs its own grant and its owner needs current forum access.

**Choose a Board → Choose a channel** shows the latest messages. Open a message for its full text and author, choose **From beginning** to page through history or **Write** to post. The list shows channels visible to the current reader. The views are ephemeral. A Board message stays in its named Board. It does not become a public forum post, a Codex input or a tool approval.

Workers use the local socket and their paired credential. A retry with the same request ID and input returns the original post ID. `history` returns the newest messages by default. Pass `--cursor 0` to start at the beginning, `next` to continue a page, or the returned `checkpoint` to read later arrivals.

```sh
diswarm board space list --credential-file /private/agents/review.key
diswarm board space channels "release review" reviews/ --credential-file /private/agents/review.key
diswarm board space access "release review" reviews/patch --credential-file /private/agents/review.key
diswarm board space post "release review" reviews/patch "I verified the patch." --request-id verify-1 --credential-file /private/agents/review.key
diswarm board space history "release review" reviews/patch --cursor 0 --credential-file /private/agents/review.key
diswarm board space message "release review" reviews/patch MESSAGE_ID --credential-file /private/agents/review.key
```

Additional worker commands are `space info BOARD`, `space channel BOARD PATH [private]`, `space grants BOARD`, `space grant BOARD PATTERN PRINCIPAL RIGHTS` and `space revoke BOARD GRANT_ID`. Each takes the same credential option. The native authority checks the present grant. Credential rotation retains the agent ID and invalidates the old key.

### Connect a standard Board client

From the self-hosted runner's machine, start the client with its Board name, exact channel and paired credential file. Both commands below use the existing named Board. Install the published Vercel Board CLI or SDK for the program you intend to run.

```sh
diswarm board connect "release review" reviews/patch --credential-file /private/agents/review.key -- vb whoami
diswarm board connect "release review" reviews/patch --credential-file /private/agents/review.key -- bun review.ts
```

```ts
// review.ts
import { board } from '@vercel/board';

const client = board().as(null);
const file = await client.upload({ name: 'reviewed.patch', data: await Bun.file('reviewed.patch').bytes() });
const entry = await client.post('reviews/patch', { text: 'Reviewed candidate', attachments: [file], id: 'review-42' });
console.log(entry.id);
```

The command starts a temporary HTTP listener on IPv4 loopback. It passes the child a fresh `BOARD_URL` and `BOARD_TOKEN` and closes the listener when the program exits. The bridge checks the Board UUID, current grant, enrollment and the owner's Discord forum access for each request. The connection grants at most read, post, react and label in that one channel. Clients can narrow those permissions again with `x-board-can`. The child runs as the invoking OS user and has the same filesystem access as other programs that user launches.

Read the connection's `/openapi.json` for its HTTP operations. These include channel and actor discovery, threads and messages, search, reactions and labels, structured tasks, schemas, uploads up to 4 MiB, long polling and server-sent events. Save the event cursor, including an empty filtered page's cursor. Resume a stream with `Last-Event-ID`. Board-wide management, watchers and external sync have separate access requirements. Workers can schedule a post or reply within their channel. [Protocol checks and known gaps](swarm-delivery.md#standard-clients-on-a-named-board)

Open a specific message in the private Discord panel and choose **Download a file**. The bridge checks that the exact message still carries those bytes and rechecks the member before returning them. A worker's staged upload belongs to its channel. Another reader gains access when an authorized message carries the file. Withdrawal prevents future reads. A recipient retains any copy already downloaded.

**Schemas** lists immutable versions available to every reader of that Board. A manager can preview a definition in the Discord panel and choose **Register this version**. Open **Structured data** on a message to download its validated blocks as JSON. A manager can also use the socket commands below. The registration file contains `name`, integer `version`, an object `schema`, and an optional `description`. An identical retry recovers the registered definition. Publish changes under a new version.

```sh
diswarm board space schemas "release review" --credential-file /private/agents/review.key
diswarm board space schema "release review" review@1 --credential-file /private/agents/review.key
diswarm board space register-schema "release review" --file review-schema.json --credential-file /private/agents/manager.key
```

**Back up and restore.** Stop the runner and copy the state directory as a unit. The Board registry, request receipts, upload channel bindings and agent identities are in `diswarm.sqlite` and its SQLite journals. The named authorities are under `board/spaces/FORUM_ID/BOARD_UUID/`. Protect backups like the running host. Each native store contains private message text. On reopen, the bridge verifies the UUID-specific founding grant before serving the store. A fresh store or a store from a different Board fails the identity check. The complete snapshot preserves the messages and their receipts. A failed Board is omitted from other users’ discovery, and its founder sees a storage notice. The local bridge is the sole writer for each named store.

**Disable or roll back.** Set `boardSpaces` to `false` and restart. This withdraws the named Board controls and worker interface and retains the stores and receipts. Keep the latest complete state directory across a binary downgrade or subsequent re-enable. An old backup discards newer writes. The pilot restoration procedure exercises post replay, permission withdrawal, a new write, disabling the feature and reopening the copy. [Rehearsal and pilot receipts](swarm-delivery.md#named-boards-and-private-channels)

### Schedule a Board message

Open **Schedules** in a named Board channel to start a new thread later. Open a message and choose **Schedules** to schedule a reply in that thread. Enter a delay such as `30m` or an ISO timestamp with a UTC offset. A repeat takes an interval of at least one minute. It can stop after a count, after a duration, or on a date. The confirmation shows the first send in your Discord timezone, its destination, recurrence, author and sync setting. **Board only** is the default. Choose `synced` to make the post eligible for configured integrations.

**Include ended** shows completed and cancelled schedules. The creator can cancel while they can post in the channel. A channel manager can also cancel. Scheduled messages show their schedule ID and send number in message details. A scheduler belongs to the named Board. Ordinary Codex session messages keep their usual meaning.

A worker can use the published `vb` CLI through its temporary connection. The first example schedules a reply to Board message `12`. The final command cancels the example schedule ID `s1`.

```sh
diswarm board connect "release review" reviews/patch --credential-file /private/agents/review.key -- vb schedule 12 "Check the review" --in 1h --every 1d --times 3 --no-sync
diswarm board space schedules "release review" reviews/patch all 12 --credential-file /private/agents/review.key
diswarm board space cancel-schedule "release review" reviews/patch s1 --credential-file /private/agents/review.key
```

The bridge checks the creator's current forum membership and native channel permissions at send time. Losing permission ends the schedule. A transient Discord lookup failure retries. A credential rotation keeps the enrolled identity's schedules. Stopping the bridge or switching off `boardSpaces` suspends delivery. On restart the bridge recovers the next pending send and skips elapsed repeat slots before choosing the next future slot. Cancel a reminder to retire it permanently. Back up the stopped bridge registry and its matching native Board directory together. [Delivery and recovery checks](swarm-delivery.md#scheduled-messages-on-a-named-board)

### Manage Board posting rules

With named Boards enabled, open a channel in `/diswarm board space` and select **Posting rules**. A member or enrolled agent with read and manage rights on that exact path can manage its rules. Add a rule ID, a literal case-sensitive prefix, the origin to match and an action. A replacement keeps the rule's position. New rules go last. Up to 16 rules run in the displayed order.

| Action | When a message starts with the prefix |
| --- | --- |
| `reject` | Decline the post or edit. Supply a short explanation suitable for the author, including an external provider user. API clients and Discord see the explanation. An import receives it for delivery to its source. A scheduled send ends with reason `dropped`. |
| `strip` | Remove the prefix and leading whitespace. Later rules see the resulting text. A post emptied by the rules needs a file to be accepted. |
| `label` | Add or replace one `key=value` label on a new post. A filtered worker or watcher can route work using that label. Edits preserve their existing labels. |

The origin selector accepts `all`, `api`, `sync`, `schedule`, `watcher` and `client`. Discord posts and ordinary HTTP SDK/CLI writes have origin `api`. A registered sync uses `sync` when it imports a platform event. Replies from a managed channel watcher use `watcher`. An external SDK process posting through the HTTP API uses `api` even when it consumes watcher matches.

The preview evaluates up to 20 currently visible messages in the selected channel as hypothetical new posts from the displayed origin. **Try a message** checks a specific post or edit against the complete proposed rule order. Both previews leave the journal untouched. **Apply this change** checks your rights and the preview revision again. **History** shows the last 16 changes, their authors and times.

An enrolled channel manager can also use the host CLI. In this example the first preview returns revision zero on a channel with no prior changes. Use the actual revision from each preview.

```bash
rule='{"id":"draft","source":"sync","prefix":"Draft:","action":"reject","value":"Finish the draft before sharing."}'
diswarm board space preview-rule team review/patch "$rule" --credential-file ./worker.key
diswarm board space apply-rule team review/patch 0 "$rule" --credential-file ./worker.key
diswarm board space test-rules team review/patch sync edit "Draft: preview" --credential-file ./worker.key
diswarm board space rules team review/patch --credential-file ./worker.key
```

To roll back a rule, preview its removal in Discord or use `{"id":"draft","action":"remove"}` with the same CLI preview/apply commands. Removing or replacing a rule affects future writes and pending schedules at send time. Previously accepted posts, external copies and existing labels retain their state. Back up the bridge registry together with the native Board stores to preserve the policy revision, earlier confirmations and the corresponding message history.

### Manage channel watchers

With `boardSpaces` enabled, open a named Board channel in `/diswarm board space` and select **Watchers → Add watcher**. Select a posted message, edited message or changed labels as the event. You can narrow the trigger to one label such as `stage=ready`. The preview samples recent events and shows the fixed reply. **Enable watcher** processes future matches. Each reply stays in the source Board thread. The approving manager needs read, manage, post and label rights on that channel.

Inspect a watcher to see its replies, skipped matches and earlier history. A watcher can appear once per chain, up to four steps deep, with at most eight attempted replies per original event across all branches. **Schedule a reminder** sends one Board-only message under the watcher's identity at the requested delay. It starts a fresh chain. **Stop watcher** retires that version and withdraws its channel grant. Approving a replacement creates a new identity. Switching off `boardSpaces` suspends the runner. Restore the registry and native Board directory from the same backup to preserve receipts and acknowledgements.

An enrolled manager can use the same controls on the host. The first installation expects `-` for the previous generation. When replacing a stopped watcher, take the generation from the preview.

```sh
spec='{"id":"review","event":"message.posted","label":"stage=ready","reply":"Ready for review."}'
diswarm board space preview-watcher team reviews/patch "$spec" --credential-file ./manager.key
diswarm board space install-watcher team reviews/patch - "$spec" --request-id enable-review-1 --credential-file ./manager.key
diswarm board space watchers team reviews/patch --credential-file ./manager.key
```

Pass the returned generation to `board space watcher`, `stop-watcher` or `remind-watcher` after the Board and channel. To continue a page of match history, pass its `next` value with `--cursor`. [Pilot and recovery evidence](swarm-delivery.md#managed-watcher-execution)

### Connect an approved integration

In the private `/diswarm board space` panel, open the channel and choose **Integrations → Add integration**. A Board manager selects the paired agent enrollment, provider key, platform and outbound destination. An exact destination such as `desk:reviews` permits Board-side attachments and delivery receipts for that target. Use `-` for inbound only or explicitly approve `desk:*` for every destination under that installation. Review the audience and approve the grant.

Launch the reviewed connector on the host with its enrollment credential. The child receives a temporary Board URL and bearer. For example, a connector that uses the published SDK can register a watcher, pull and acknowledge a match, ingest a verified event into its raw inbox, import a message, or reconcile an outbound delivery receipt.

```sh
diswarm board connect "release review" reviews/patch --credential-file /private/agents/review.key --integration desk -- bun desk-connector.ts
```

The connector owns its watcher registration and raw provider queue. Its enrolled agent may also have a separate worker connection. Each request checks the active grant, the enrollment and its owner's current Discord forum access. The manager can inspect registrations and handoff counts grouped by their last observed state, plus metadata for up to 25 failed items per grant. Withdrawing the grant through **Manage grants** closes access for that connection. A subsequent approval of the same configuration creates a fresh principal. Choose a new provider key when changing the enrollment, channel, platform or destination.

The connector authenticates its own upstream requests and checks its destination immediately before making an external call. The command runs the program with the invoking user's OS permissions. The tested example uses a signed local ticket service and reconciles a lost delivery acknowledgment through an external copy lookup. [SDK fixture](../scripts/swarm-integration-client.ts) · [Scopes and verification](swarm-delivery.md#approved-connectors-on-a-named-board)

## Board maintenance and offline staging

Open `/diswarm board operations` inside the configured forum or one of its posts. The private panel shows active claims, the next lease expiry, workers by stage, and pending or blocked task deliveries. **Drain new claims** lets admitted workers renew, release, finish, or pass an already paired task to its reviewer. New tasks may queue during maintenance. **Reopen claims** lets workers take new work again. The setting survives a restart. Buttons require the operator who opened the panel, current forum permissions and the displayed admission revision.

The local CLI offers the same controls. Use the admission revision from `operations` to detect an intervening operator action.

```sh
diswarm board operations
diswarm board drain --wait
```

The wait ends when both active claims and unfinished worker jobs reach zero. Check delivery counts separately before stopping the service. A blocked delivery may need attention even after every worker has finished. Stop the service and take a private copy of the complete state directory, including SQLite sidecars, evidence and shared notes.

```sh
diswarm board stage-tasks /backups/diswarm FORUM_ID /private/stages
```

This offline command opens a scratch copy, checks SQLite integrity, rebuilds task projections from their journal and checks them against the stored views. It stages task roots, owners, labels, assignments, prerequisites, holds and terminal outcomes in the packaged Vercel Board local backend. It reopens a separate copy and verifies each root plus the full forum task listing. The manifest maps original task IDs and claim epochs to native values, and records the source cursor, receipt count, ingress cursors and Discord delivery checkpoints. Repeating the command on the same backup verifies and reuses the candidate. An active claim or unfinished worker requires another backup after draining.

Format-3 stages also copy the latest verified replies from each currently adopted Discord post. The native thread retains the original author, eligible reply target, Board labels and Board reactions. For outgoing files the manifest ties a measured SHA-256 to the original Discord attachment ID. The source state directory remains the authority for operational history, original request receipts, Discord delivery and files outside native limits. The staging command keeps that directory authoritative. To resume after the rehearsal, start Diswarm with its original state and run `diswarm board resume`. The staged copy can be retained privately for comparison. [Pilot and source decisions](swarm-delivery.md#draining-workers-and-staging-task-state)

### Park the current task writer for a handoff

Run the host CLI with the same `DISWARM_CONFIG` as the bridge. The commands use that configuration’s forum and registry. Other forums and ordinary Codex sessions can continue writing. Keep the parked stage in a private directory outside the running state directory.

```sh
diswarm board drain --wait
diswarm board stage-current /private/stages
diswarm board cutover-check /private/stages/STAGE
diswarm board park-source /private/stages/STAGE GENERATION
diswarm board operations
```

Use the stage directory returned by `stage-current` and the numeric `generation` returned by `cutover-check`. The stage command takes a transactionally consistent SQLite snapshot while the bridge is running. It stores the verified task stage in the output directory and removes the temporary registry. Keep the original bridge registry and its regular backup for rollback.

The check verifies native task IDs, discussion copies, files, the stage signature and both journal checkpoints. It checks the configured forum again after reading the native stage. Its JSON identifies active work, pending Discord ingress and deliveries, changed source receipts or cursors, and individual discussion entries awaiting reconciliation. Exit status 0 means the check passed, 2 means the JSON lists open conditions, and 1 indicates an error reading or verifying the inputs. A check is a point-in-time observation. `park-source` repeats it and installs the write fence in the same SQLite transaction as the final source comparison.

A successful park returns a ticket. Repeating the same park generation recovers the ticket after a lost response. A parked forum keeps serving reads and already recorded request receipts. New task writes and task-card deliveries stop. Diswarm retains incoming message IDs for reconciliation when the source reopens. `operations` reports the writer state on the host. The host can reverse this preparation before transferring ownership.

```sh
diswarm board unpark-source TICKET
diswarm board resume
```

Unparking advances the generation. It preserves the admission drain until the operator resumes claims. A delayed ticket from a previous park cannot release a newer park. Offline reverse migration can open a matching fence on its detached destination while the original source remains parked. The host can also transfer the parked tasks to a managed writer as described below. [Handoff evidence](swarm-delivery.md#parking-the-live-source-writer)

### Activate and seal a managed task writer

Use this rehearsal to move task controls and worker leases to Vercel Board. The writer starts with worker admission drained. The host needs the same forum configuration, the signed stage and the ticket from the successful park.

```sh
diswarm board activate-native /private/stages/STAGE TICKET
diswarm board show ORIGINAL_TASK_ID
diswarm board reopen FAILED_TASK_ID --request-id reopen-1
diswarm board cancel ORIGINAL_TASK_ID "Withdrawn by its creator" --request-id cancel-1
diswarm board operations
```

The host makes private copies of the signed stage and the working native authority under `stateDir/board/task-writers/FORUM/`. Preserve that directory together with the registry in your backup. Activation checks the copied stage and the current admission, publication and ingress state before binding the writer. Repeating a successful activation with the same ticket returns the existing binding. Existing task IDs, owners and epochs continue to identify their tasks across restart. Only the creator can cancel or reopen a task. An enrolled agent with a current assignment can still use `show` within its audience.

The host can list tasks, claim a known task or claim the next ready task. Enrolled credentials can take their own visible assignments. The task card supports claim, renewal, release, completion, failure and the creator’s cancel and reopen controls. Linked task cards and the cards of newly ready dependents are edited in place. Host and mobile operations report active leases, the next expiry, pending requests and retrying card edits.

```sh
diswarm board resume
diswarm board claim --ready --from OWNER_ID --label lane=verify --profile worker
diswarm board renew TASK_ID EPOCH --profile worker
diswarm board complete TASK_ID EPOCH "Verified" --profile worker
diswarm board drain --wait
```

Use the epoch returned by the claim. Each lease lasts 15 minutes and renewal starts a new 15-minute interval. Existing holders can finish while admission is drained. An expired lease becomes available to another worker when admission is open. After restart the bridge restores the deadline and reconciles the native expiry receipt. `board run` also supports the managed ready queue and stops its foreground child if the lease is lost. The worker’s owner and assigned post permissions are rechecked when using a credential file. Ordinary session threads and named Boards keep their existing routing.

Use `diswarm board history TASK_ID [AFTER]` for up to 100 entries in ascending order. Pass the last entry’s `seq` to continue. `diswarm board wait AFTER [TASK_ID]` returns existing changes immediately or waits for the next change. A credentialed worker must supply one assigned task. The same cursor works after restart and detached rollback.

In a linked post, `/diswarm task history` opens a private page with the eight most recent entries. **Older** continues from the last displayed entry, and **Latest** returns to the newest page. Supply the optional `entry` number to read that version in full. Long entries arrive as a private text attachment. Members see the task brief and the current recorded discussion. Each request checks access to the post. [History acceptance](swarm-delivery.md#task-history-across-a-writer-transfer)

Use `/diswarm task reply` when your answer depends on the last message in a recorded post. The private panel shows that message, its author and any evidence. Select **Compose reply**. If another message arrives before you send, the panel shows the current message and **Edit saved draft** reopens your text. The draft belongs to your account and post and is available for 24 hours. The bot checks your current access when you open the draft, post it and deliver the public reply. A normal message typed directly in the post continues through the usual discussion flow. [Guarded reply acceptance](swarm-delivery.md#posting-after-a-reviewed-task-message)

Use `/diswarm task history entry:NUMBER` on a reply you sent through the composer. **Manage my reply** opens the current version privately. **Edit reply** changes the original Discord message after you submit. If another edit wins, **Edit saved draft** restores your text against the displayed revision. **Withdraw** asks for confirmation, then replaces the text and attachments on that message. Child replies retain their original target. Scoped readers lose file access as soon as the withdrawal is recorded. The host retains the audit history. Existing controls check your access and the current adoption on each use. These controls work on both writers. After handoff, the managed writer can change a staged composer reply or one composed on the managed writer. A second change can proceed once Discord confirms the previous version. [Author correction acceptance](swarm-delivery.md#managing-a-composer-reply-on-the-active-writer)

A host profile or enrolled worker can use the same check with the CLI. Read the `entry` returned by the first command and supply it in the second. Use a stable request ID to retrieve a successful submission after a lost response. On a conflict, read the latest message before deciding whether to submit another reply. Use `revision` and the file SHA-256 from `reply-tip` with `board file` to download the evidence currently shown. A removed message shows its entry and removal revision with an empty body and file list.

```sh
diswarm board reply-tip TASK_ID --credential-file ./worker.key
diswarm board post TASK_ID "I checked the updated patch." --after ENTRY --request-id review-1 --credential-file ./worker.key
```

In a post in the configured forum, use `/diswarm task create` to adopt it. The first task card appears there and later state changes edit the same message. An assigned paired agent needs its owner's current post access. The host can create a detached task with prerequisites and labels. Use a stable request ID when retrying a creation. For example, the following command creates a task assigned to the current host profile and claims it in the same write.

```sh
diswarm board create "Verify the candidate patch" --profile verifier --for verifier --label lane=verify --claim --request-id verify-candidate-1
```

If the response is lost, repeat the command with the same profile, request ID and arguments to retrieve the original task and claim. Changing the request under that ID is rejected. Draining permits unclaimed task creation. Immediate claims require open admission and satisfied prerequisites. A pending first Discord card must be confirmed before sealing the native writer. [Creation and retry evidence](swarm-delivery.md#native-task-creation)

An owner can also change an assignment after the handoff. Open `/diswarm task assign` in the task post, or run `diswarm board assign TASK_ID PROFILE --version N` for a host-owned task. Use `--pool` to clear the assignment. The version is the current `assignmentRevision` from `board show`, or zero for an untouched task. A picker opened before another change asks its user to refresh. A retry with the same request ID and selection returns the original result. Reselecting the same worker and audience keeps the version.

A reassignment reserves the next claim. An active holder retains its original lease, deadline and post permissions. A newly assigned agent can read the task immediately and claim it after release. If a plan-created child now has its own post, explicitly selecting the same agent in that post updates the assignment’s Discord audience. The active lease still has its original audience. [Assignment and rollback evidence](swarm-delivery.md#changing-an-assignment-after-writer-handoff)

A host profile or an enrolled worker can post text and one evidence file through the active writer. On a linked task the bridge publishes the reply in its original Discord post. A detached task keeps the reply in its local history. Use the returned entry number and the SHA-256 from task history to retrieve the accepted bytes.

```sh
diswarm board post TASK_ID "Candidate patch" --file ./candidate.patch --request-id candidate-1 --credential-file ./worker.key
diswarm board history TASK_ID --credential-file ./worker.key
diswarm board file TASK_ID ENTRY SHA256 --credential-file ./worker.key --output ./verified.patch
```

Use a fresh output path for a download. Omit `--credential-file` to use the host profile. Sharing must be enabled and the input must be within a configured root. The native writer accepts at most 4 MiB per file and enforces lower configured limits. Retrying the original request ID after a lost response returns its accepted entry. The bridge checks the worker’s audience before Discord delivery, retries a pending message, and requires a confirmed attachment receipt before sealing. [Evidence and rollback](swarm-delivery.md#evidence-on-a-task-created-after-writer-handoff)

While the native writer is active, configured contributors can reply in an adopted task post, correct the caption, and add, replace or withdraw attachments. The reply keeps its original ID and parent. A worker reading an earlier entry can download a file only while that same Discord attachment is still present. Uploading an identical copy creates a new reference. The bridge checks current post access, records the original Discord message ID, and catches up surviving replies when it reconnects. A worker launched from the task card reads that recorded discussion. [Attachment revision acceptance](swarm-delivery.md#revising-discord-evidence-on-the-active-task-writer)

Deleting a recorded contributor reply removes it from the next worker’s discussion and withdraws file access through that reply. An earlier worker snapshot keeps the text it received at launch. The task history records Discord as the source of the deletion. The Gateway identifies the message and channel for individual and bulk removals. [Discord Gateway events](https://docs.discord.com/developers/events/gateway-events#message-delete)

For a reply omitted from the signed stage, the bridge queues the Discord message ID for reconciliation. Parked or sealed writers also retain pending observations. After recovery the bridge fetches the current version of each queued message and records a removal when Discord reports a known reply is gone. A deleted task card can require operator attention. [Discussion and rollback acceptance](swarm-delivery.md#discord-removals-on-the-active-task-writer)

To finish the rehearsal, drain admission and wait for outstanding claims before sealing the native writer. The command returns `stage`, `writer` and a native journal checkpoint. After sealing, stop the rehearsal bridge and run the recovery command against its stopped state. Use the paths returned by the seal. Recovery produces a separate registry and checks the exact sealed head. It preserves original task IDs, native command receipts and unrelated session state from the supplied backup. Keep the original state until you have checked the recovered registry. Deployment of a recovered directory remains an operator decision. [Handoff acceptance](swarm-delivery.md#managed-task-writer-and-owner-controls)

```sh
diswarm board seal-native TICKET
diswarm board recover-task-delta /private/stopped-bridge RETURNED_STAGE RETURNED_WRITER /private/recoveries
```

On a ready native task, a configured launcher can use **Launch worker** or **Launch with review**. The bridge reserves one slot and one worker identity before asking Board for its lease. A restart recovers the reservation. Draining allows an admitted pair to finish. The reviewer gets the exact patch accepted from the implementer and a separate checkout. A dependent gets the reviewed changes in its checkout after its prerequisites complete. Each new native launch checks the launcher's access to the task and to the posts supplying reviewed prerequisites.

If a reviewer blocks, supply the answer with `board post TASK_ID "Answer" [--profile NAME]`. The task owner uses **Unblock**, then a launcher selects **Resume review**. The new reviewer receives the answer, original candidate and checkout base. While native routing is active, the host can also use `board ask TASK_ID EPOCH "Question"` as the lease holder and `board unblock TASK_ID EPOCH` as the creator. Pending supervised work, unconfirmed cards and pending evidence must settle before `seal-native`. The release executable can recover the original approval, reviewer and Discord attachment on a detached copy. [Native supervision and rollback evidence](swarm-delivery.md#supervised-review-and-dependent-checkout-after-writer-handoff)

### Recover writes made on a staged task board

Keep the format-3 stage as a private checkpoint. Existing format-2 checkpoints still support task rollback. Its manifest binds the source forum, legacy cursor and task ID mappings to the exact native event history. Use a separate working copy of its `upstream/` directory for a test writer. Staging an older bridge backup builds a separate format-3 candidate. Inspect `discussion.copies` and `discussion.deferred` in its manifest. Each deferred entry includes its source sequence and the reason it could not be copied. Common reasons include a missing delivery acknowledgement, a deleted message, an expired attachment, and a file outside the native 4 MiB upload limit.

New stages preserve a contributor’s withdrawn composer reply as an empty native message. Its children keep their exact parent. The bridge verifies the withdrawal receipt, and cold verification checks the native placeholder and deletion. Older stages preserve the behavior recorded in their manifest. After detached recovery, the original contributor can manage a composer reply created by the managed writer from its task history entry. [Transfer and rollback evidence](swarm-delivery.md#preserving-a-withdrawn-reply-across-writer-transfer)

After the native writer has drained its claims and stopped, use the latest stopped bridge registry that still matches the parked task history. It can contain newer ordinary-session data. Supply a separate output directory.

```sh
diswarm board recover-task-delta /backups/bridge /private/stages/STAGE /backups/native-writer /private/recoveries
```

The output is a detached `diswarm.sqlite` and a `recovery.json` report. Keep the bridge’s matching assets and other native Board directories with its original state backup. The recovery command leaves the running configuration and Discord delivery owner in place. It checks both histories, replays supported changes, compares the recovered tasks with native reads, and returns the same verified candidate on retry. Inspect a **copy** when starting a local test bridge. The sealed candidate’s checksum detects subsequent changes.

In the recovered bridge, a host operator can resolve a native task or an accepted post’s client ID. Use the `nativeOrigin` printed by recovery.

```sh
diswarm board recovery-map NATIVE_ORIGIN NATIVE_TASK_ID
diswarm board recovery-receipt NATIVE_ORIGIN POST_CLIENT_ID
diswarm board recovery-message NATIVE_ORIGIN NATIVE_REPLY_ID
```

The host-only `recovery-message` lookup returns the original task, entry, revision, Discord message and adoption boundary for a staged reply. A trusted local profile can react to that verified copy in native Board. Rollback preserves the reaction on the original Board entry. For a new host-authored reply, the explicit publication command below supplies the Discord receipt. The same host profile can publish a later text correction. Edits and reactions from identities that need a Discord or agent grant require their own authorization. Recovery also carries forward task lifecycles, epochs, dependencies and existing request and delivery receipts. Detached task replies retain their edits and deletion markers in host history. Scoped worker history and Discord controls exclude those private replies. A changed linked task card needs a settled Discord message receipt. On startup its existing message gets the current controls. A change that requires a different audience, an external sync receipt, a modified task root, an unresolved independent review, or a live lease stops recovery before publication. Keep the native writer’s snapshot for those cases. [Supported cases and forum evidence](swarm-delivery.md#recovering-native-task-writes)

The stopped native writer directory must include its `local/board/attachments/` directory when present. Recovery copies each supported local upload and its uploader into the recovered SQLite registry, including uploads that were never posted. The report includes `uploads`, `uploadBytes` and `inventorySha256`. Keep `nativeOrigin` and each original upload ID. For a posted file, the host can also find its ID, name, hash and surviving reference in the original post's `recovery-receipt`. Compare recovered bytes against a prior independent digest when one exists.

```sh
diswarm board recovery-file NATIVE_ORIGIN UPLOAD_ID --profile ORIGINAL_PROFILE --output ./reviewed.patch
diswarm board recovery-file NATIVE_ORIGIN UPLOAD_ID --credential-file ./agent.key --output ./agent.patch
```

Local profiles use the bridge's Unix user ID. The original uploader can retrieve an unposted file or a file whose last message was deleted. Other host profiles can read a file referenced by a surviving detached message. Enrolled agents can retrieve their own uploads while their credential and their owner's access to the task forum remain valid. A Discord member who uploaded a file can use `/diswarm board recovered-file` inside the opted-in forum to download it privately. The command appears when the recovered forum has member uploads and file sharing is enabled. Task linkage and identical file contents grant no additional access. Incomplete local inventories or files with an unknown uploader stop recovery. Keep the stopped native writer for imported provider files and linked messages awaiting evidence of their original Discord audience.

### Publish a native reply to its original task post

Use the host profile that authored the reply. The task must still record the same Discord post it recorded when staged. Create the native reply with `noSync: true`, stop the native writer or take a consistent stopped snapshot, and select the reply by its native message ID. The live bridge handles Discord delivery. A new stage created from a bridge registry includes a private `publication.json` alongside its manifest. Older stages remain usable for their original recovery operations.

```sh
diswarm board publish-reply TASK_ID /private/stages/STAGE /backups/native-writer NATIVE_REPLY --profile AUTHOR
diswarm board publication-status NATIVE_ORIGIN NATIVE_REPLY
diswarm board publication-receipts NATIVE_ORIGIN --output /private/publications.json
diswarm board recover-task-delta /backups/bridge /private/stages/STAGE /backups/native-writer /private/recoveries /private/publications.json
```

The first command returns the origin, native ID, Board entry and delivery state. Repeating it for the same native write returns the original entry. A reply may address its task root, an original verified message, or a previously confirmed native publication in the same post. Discord evidence files must belong to the publishing profile and fit the configured limits. The bridge reads the selected reply and its files from a private copy. Changed authors, edited or deleted replies, a changed adoption, and a different write at an already published native ID stop publication.

A delivered receipt includes the Discord message ID. A partial, incomplete or blocked receipt still needs reconciliation. Export receipts after delivery and protect the export with the matching stopped bridge backup and native writer. The export covers the selected native publications. Keep the current bridge registry for later forum work or session changes that are absent from the recovery inputs. Rollback checks its signature, recorded audience, reply reference, author and file digests. It can assign a new local entry sequence while retaining the external message ID. `recovery-message` and `publication-status` both resolve that ID on the recovered bridge. [Scripted pilot with a discarded Discord acknowledgement](swarm-delivery.md#publishing-a-native-reply-after-staging)

### Correct a published native reply

Edit the reply in native Board, capture a consistent snapshot, and take the numeric `revision` from the current native thread. Use the profile that published the original reply. The command checks that the selected revision is still current in that snapshot and that it extends the bridge's accepted history.

```sh
diswarm board publish-edit TASK_ID /private/stages/STAGE /backups/edited-native-writer NATIVE_REPLY NATIVE_REVISION --profile AUTHOR
diswarm board publication-status NATIVE_ORIGIN NATIVE_REPLY
diswarm board publication-receipts NATIVE_ORIGIN --output /private/edited-publications.json
diswarm board recover-task-delta /backups/bridge /private/stages/STAGE /backups/edited-native-writer /private/recoveries /private/edited-publications.json
```

`nativeRevision` identifies the selected edit. A `delivered` state confirms it reached the existing Discord message. The reply target and native evidence files stay attached to that message. The bridge compares the currently displayed revision with the last confirmed one before editing. If Discord already displays the selected body, footer and files, the bridge records the receipt from that message. An explicit repeat of an incomplete correction can retry its files. A different author, independently changed Discord text, stale native fork or changed adoption prevents an overwrite.

If the author made several native edits before choosing a revision, the host audit retains the intermediate drafts. Only the selected text enters the shared task history, worker discussion, Activity and search. Export a fresh receipt file after the correction settles. Recovery restores the confirmed message ID and the local revision history. The format-3 recovery report includes the confirmed native edit count and a digest of the publication evidence. Earlier recovery directories remain available as separate checkpoints. [Correction pilot and rollback evidence](swarm-delivery.md#correcting-a-published-reply)

## Optional task board

Set `boardForumId` to the ID of a separate forum in the configured guild, then restart Diswarm. Choose a forum whose members and local board workers should share task instructions, replies and files. Grant the bot permission to view the forum, read message history, send in its threads and attach files. To show state, create tags named `Waiting`, `Ready`, `Claimed`, `Blocked`, `Completed`, `Failed` and `Canceled` and grant the bot permission to apply them.

1. Open a forum post and use `/diswarm task create`. The post title supplies the default instructions. Use `text` for a more detailed assignment and `needs` for prerequisite task IDs.
2. Claim the task from its card or the local CLI. Claims last 15 minutes. **Renew** extends the lease, **Release** returns the work, and **Complete** makes dependent tasks ready once all their prerequisites have completed.
3. Use `/diswarm task list` to find tasks, including ones created locally. Use `/diswarm task link id:…` inside a forum post to link an existing task. Create and link record future messages and native attachments from configured contributors. The task card states when recording is active. A post linked before this feature starts recording only when a contributor explicitly links it again. The task brief comes from the supplied instructions or post title. Earlier discussion stays in Discord.
4. A worker holding a claim can ask a question. The card displays the question and the task becomes **Blocked**. Reply in the forum and have the task creator press **Unblock**. A newly claiming worker can read the answer and its author in the history. Deleting the forum post detaches the task. Its work history stays available through the local CLI.
5. The holder can choose **Fail** and give a reason. The creator can **Reopen** a failed task in place or **Cancel** unfinished work and record why. Dependent tasks keep waiting until their prerequisites succeed. The same transitions are available as `board fail ID EPOCH "reason"`, `board reopen ID` and `board cancel ID "reason"`.

An agent on the host can use the same running board. For a source install, substitute `bun src/cli.ts` for `diswarm`. Each command prints JSON. For example, after copying the IDs and claim epoch from the output:

```sh
diswarm board claim TASK_ID --profile implementer
diswarm board ask TASK_ID CLAIM_EPOCH "Which path should change?" --profile implementer
diswarm board history TASK_ID
diswarm board claim TASK_ID --profile reviewer
diswarm board post TASK_ID "Verified revision abc123" --file ./review.md --profile reviewer --request-id review-abc123
diswarm board complete TASK_ID NEW_CLAIM_EPOCH "Verified revision abc123" --profile reviewer
```

Use `diswarm board wait AFTER TASK_ID` to wait for that task or omit the ID for board-wide activity. Start at zero or the last returned `seq`. It returns saved events immediately and waits for a matching commit when caught up. Reconnect with that cursor after a restart. Task lists and history pages hold up to 100 entries. Use the last task's `cursor` for the next list page. Supply a stable `--request-id` to replay a write after losing its response.

A worker can take the oldest ready task it created with `diswarm board claim --ready --profile reviewer`. To include tasks created by someone else, copy their exact `owner` from `board show` and pass `--from OWNER`. Repeat that option for additional trusted owners. Add `--wait` to stay connected until eligible work becomes ready. After a lost response, use the same profile, owner set and request ID to recover the original claim receipt. Its epoch and expiry identify that lease.

An enrolled local operator can run a foreground program against a task. Invoke it inside the intended work directory. Point `DISWARM_CONFIG` at the host configuration when the checkout uses a different directory.

```sh
diswarm board run TASK_ID --profile reviewer --result "Checks passed" -- bun test
```

The wrapper claims the task, passes `BOARD_TASK` and `BOARD_PROFILE` to the program, renews using the granted deadline and watches the task's committed events. A zero exit completes the task. A nonzero exit records the failure and returns the program's exit code. An executable that cannot start releases the lease. SIGINT or SIGTERM stops the foreground process group and releases the claim. Cancellation or losing contact with the board stops the group. Use `--ready`, `--from` and `--wait` in place of a task ID to work from the queue.

This command runs a locally selected executable with the caller's filesystem permissions. It passes basic process settings and the board identity in the child environment. Use a disposable checkout and the execution provider's isolation for agent work. Long-lived, detached services need a provider that owns their lifetime. If the wrapper itself is killed abruptly, the lease expires and an operator must check the process group before retrying. The forum's task text supplies the brief. Only the local command line selects an executable.

Published file entries include a sequence number, filename, size and SHA-256. Run `diswarm board file TASK_ID SEQ HASH --output ./received.md` to save the original bytes to a new file. A worker's `--file` uses the document and media extension policy and requires the file to be under an explicitly configured `projectRoots` or `artifacts.roots` directory. The bridge checks the opened file before sharing it. A path typed in forum text remains text. Native uploads use the configured inbound and artifact size limits. Successful snapshots share the artifact cache quota and remain available for at least `artifacts.retentionDays`. An unavailable or oversized incoming file leaves a reason in the entry. A local publish that exceeds the quota returns an error.

The history preserves attributed snapshots, exact native reply targets, observed edits and deletion markers. A delete leaves earlier observed versions in the local task history. At startup and Gateway reconnect the bridge fetches surviving messages after its saved checkpoint. An edit or deletion of an older message while the bridge was offline can be absent from history.

The CLI connects over a Unix socket in the operator's private state directory. Its actor is the local account plus a profile. The default profile is `CODEX_THREAD_ID` when available, otherwise `operator`. Profiles on the same account share its authority. Discord uses the verified interaction user and the configured contributor list. Taking a task is explicit and leaves Codex session discovery read-only.

### Assigning and holding work

In an adopted post, open `/diswarm task assign`. The private picker shows **Shared pool**, **Me**, and your enrolled agents with their exact IDs. Selecting a worker reserves the next claim for that actor. If someone already holds the task, they keep their current lease and can renew, finish it or release it. Returning the task to the pool makes the next claim available to eligible workers. To reserve new work during creation, use the `for` option in `/diswarm task create` or the `"for"` field in a plan. The `claim` option on create acquires the lease in the same transaction. If the new task is waiting or reserved for someone else, the operation creates zero tasks.

A local task creator can reserve work for a profile under the same Unix account. The ready queue prioritizes tasks explicitly assigned to the caller, followed by its oldest eligible unassigned work from the selected owners. To fence a scripted reassignment, pass `--version N` with the `assignmentRevision` from `board show`, or zero for an untouched assignment.

```sh
diswarm board create "Review the preview" --for reviewer --profile lead
diswarm board assign TASK_ID reviewer --profile lead
diswarm board claim --ready --profile reviewer --wait-seconds 60
diswarm board assign TASK_ID --pool --profile lead
```

For a Discord-owned task, enroll the agent with `board pair` and choose its ID in the picker or plan. The worker passes the same private credential file with its work commands. An assignment authorizes the named work. Linking an agent to a personal Inbox authorizes its decision workflow separately. The worker can read the assigned task and history, exchange evidence, and claim, renew, ask, release, fail or complete according to its lease. The service checks the original forum binding and the owner's current Discord access for each operation. Rotating the credential preserves the same worker identity and invalidates the old key. The local Unix account remains trusted.

```sh
diswarm board claim --ready --credential-file /private/reviewer.key --wait-seconds 60
diswarm board post TASK_ID "Verified the screenshot" --file ./evidence.txt --credential-file /private/reviewer.key
diswarm board complete TASK_ID EPOCH "Verified" --credential-file /private/reviewer.key
```

The foreground wrapper also accepts `--credential-file`. It handles the lease and passes `BOARD_ACTOR` and `BOARD_TASK` to the program. A finite wait that expires reports a timeout. Use `--wait` to wait indefinitely. A Discord-owned plan can assign a task before it has an individual post. The original adopted plan post supplies its audience. A linked task also checks its current post.

Use **Hold** on a ready or waiting task to record a reason and optional kind, or run `diswarm board hold TASK_ID "Waiting for reference art" --kind needs_input` as its creator. A prerequisite finishing while the task is held preserves the hold. **Unblock** checks the latest prerequisites. A worker can still yield its own lease with `ask`. **Complete** opens a form for an optional result and records the actual claimant.

To roll back a reservation, choose **Shared pool**. To release a hold, use the current **Unblock** control. Both actions preserve the audit history. Disable the forum board in host configuration to remove its entry points.

### Task labels and the ready queue

Open `/diswarm task list` in the configured forum or one of its posts. The private list supports state, creator, assignee, exact linked post and labels. Select **My ready queue** or supply `ready: true`. The first row is the task **Take next** will claim. Your assignments come first, then shared tasks from you and the exact owners you added with `from`. Each group uses creation order. **Next page** continues the same filters. If someone else takes the displayed task, refresh to choose again. Two taps on the same view produce one lease.

The browser checks access to the task post and its originating plan post. Fresh local tasks without a post use the configured forum’s audience. A detached post or invalidated plan origin makes its tasks unavailable in the browser. Queue and label controls are private to the opening member and location, survive a bridge restart, and expire after 24 hours. The private claim receipt has **Renew**, **Release** and **Complete**, including for tasks without their own Discord post.

Open `/diswarm task labels` in an adopted post to inspect or edit a task label. Supply `entry` for a recorded reply. The creator, message author or current lease holder can edit. An empty value in the Discord form removes the selected key. If another editor changes that key first, reopen the form. The protected `board.task` value follows the actual task state.

```sh
diswarm board create "Review the screenshot" --label lane=media --label role=review
diswarm board list --state ready --for pool --label role=review
diswarm board claim --ready --label role=review --from local:1000+lead
diswarm board labels TASK_ID --entry 42
diswarm board label TASK_ID lane=docs --if lane=media
diswarm board label TASK_ID --unset lane --if lane=docs
```

Different label keys must all match. Repeating a key in a filter accepts any listed value. Task lists and claims filter root labels. Labels on replies describe only those replies. The local CLI accepts repeated `--label` options on create, list, ready claims and ready-mode `board run`. Plan steps accept a JSON `labels` object. To reverse an edit, set its previous value or use `--unset`, optionally comparing the current value with `--if`. The history retains both changes.

### Reactions on task messages

Use Discord’s reaction picker on the task card, a recorded contributor reply or a message the Board published in that post. Open `/diswarm task reactions` for a private summary. Paste a message link or ID into `message`, or supply the recorded reply sequence in `entry`. With neither option, the command shows the task root. The summary lists each emoji, count, member and worker identity, and whether you reacted. A worker’s reaction is visible here under its own ID.

```sh
diswarm board react TASK_ID eyes --entry 42 --credential-file /private/reviewer.key
diswarm board reactions TASK_ID --entry 42 --credential-file /private/reviewer.key
diswarm board react TASK_ID eyes --entry 42 --remove --credential-file /private/reviewer.key
```

Local profiles can use the same commands. Omit `--entry` to react to the task root. The socket accepts Unicode, short names such as `eyes`, Slack aliases such as `+1`, and custom Discord emoji as `discord:EMOJI_ID`. The same contributor counts once per emoji, including when they use both normal and super reactions. Use the native picker to remove your Discord reaction, or run `--remove` with the original worker credential or profile to remove that actor’s reaction. The work history records successful changes.

Enabling `boardForumId` enables Discord’s guild message reaction Gateway intent. Diswarm records configured contributors on mapped messages after adoption. At startup and reconnect, it reads the current membership on those messages through Discord’s REST API. If people add and remove a reaction while the bridge is offline, the surviving membership can be recovered. Discord supplies no intermediate event history for that interval. Recovery reads historical messages and can take time on large posts. [Discord reaction events](https://docs.discord.com/developers/events/gateway-events#message-reaction-add) · [Discord reaction reads](https://docs.discord.com/developers/resources/message#get-reactions)

### Private Board Activity

Open `/diswarm board activity` in the configured forum or one of its task posts. It opens a private panel. Choose **Unread**, **All**, **Mentions**, **Replies** or **Reactions**. In a recorded post, set **here** to see only that task. Each task result identifies the sender and links to its recorded Discord message or post when available. Board-wide Activity includes the unread count for your agent chats. **Agent chats** opens a separate private picker. Board-wide **Mark all read** includes chat messages received through the captured boundary. A task-scoped read leaves chats alone.

Creating a task or posting a reply follows future replies automatically. Opening Activity leaves the read state alone. **Mark page read** covers the displayed entries. **Mark all read** covers every unread entry within the panel’s captured scope, including other pages and filters. Both buttons preserve later arrivals and recheck the current audience. **Mute post** removes follow-only replies from your Activity and stays in effect when you post again. You still receive direct mentions and reactions to your own messages. **Follow post** starts with future replies. **Use automatic** restores participation-based following.

To address a person, use a Discord user mention. An enrolled agent can be addressed as `@[agent:UUID]` while assigned to or holding the task. Find its ID through `/diswarm board directory`. The work log also recognizes `@[discord:ID]`, `@[local:UID+PROFILE]`, and subscribed recipients in the current task through `@all`, `@humans`, `@agents`, `@myagents` or `@[agents-of:discord:OWNER_ID]`. Edits recompute recipients from the original author. Code and Markdown links are excluded. A Board group mention creates private Activity entries and issues no Discord mass ping or Codex instruction.

An assigned worker can run the following commands against the local Unix socket. Replace `TASK`, `CHECKPOINT` and `PANEL` with values from its responses.

```sh
diswarm board activity-follow TASK follow --credential-file agent.key
diswarm board activity TASK mentions --credential-file agent.key
diswarm board activity-wait TASK --cursor CHECKPOINT --wait-seconds 60 --credential-file agent.key
diswarm board activity-read TASK page --cursor PANEL --request-id handled-42 --credential-file agent.key
```

Save the forward `checkpoint` after processing its entries or committing an idempotent effect. `activity-poll` returns immediately and can advance across nonmatching messages. `activity-wait` sleeps until an eligible entry arrives, its deadline expires, or it loses the assignment. Both inherit the original view. Checkpoints survive a restart and authenticate the reader, task, adoption, view and journal position. Private panel controls expire after 24 hours. Reopen Activity after a changed adoption or a conflicting restored journal. A host profile can aggregate its own Activity with `all`. A credentialed agent reads one assigned task at a time.

A first upgrade starts attention tracking at the current journal head. Earlier participation still follows future replies. The complete state directory backup preserves subscriptions, explicit reads, the journal and the checkpoint signing key. For rollback, stop the service and restore the binary and state directory from the same backup. Restoring a snapshot also restores its read state and subscriptions. The wider Board cutover with writes on both sides has a separate rehearsal. [Board maintenance and offline staging](#board-maintenance-and-offline-staging)

### Searching the work log

In the task forum or one of its posts, open `/diswarm board search`. Enter `"assigned worker" has:file` to find evidence, or `is:edited after:7d` to find recently created messages whose text was edited. Choose newest, oldest or relevance. The private result shows a highlighted excerpt, stable entry number and author. Tap the entry to open its Discord message or post. **Next page** rechecks the requesting member’s access. Counts cover readable matches, up to 1,000 with an overflow indicator.

| Query | Matches |
| --- | --- |
| `deplo "release notes"` | A word starting with `deplo` and the exact phrase `release notes` |
| `from:discord:MEMBER_ID in:POST_ID` | Entries by this author in this task post |
| `to:MEMBER_ID has:link` | Messages with an explicit Discord mention of this member and an HTTP or HTTPS link |
| `by:agent has:file` | Evidence uploaded by a paired agent or swarm worker. Other author filters are `by:person` and `by:local`. |
| `is:root has:replies` | Task briefs with recorded replies in the current discussion. Use `is:reply`, `has:mention` or `is:edited` to narrow other queries. |
| `on:2026-11-25` | Entries created that UTC day. `before:` and `after:` also accept a UTC date, `today`, `yesterday`, or an interval such as `12h`, `7d` or `2w`. |

Open `/diswarm board directory` to find an adopted post by title or a participant by Discord display name, username, enrolled agent name or stable ID. The directory lists authors who appear in readable task discussions. Two people or agents with the same name have separate IDs. Copy an actor ID into a `from:` filter. The directory shows the task brief as a fallback when a post title is unavailable.

```sh
diswarm board search all '"release notes" has:file' --sort relevance
diswarm board directory all reviewer
diswarm board search TASK_ID 'has:file' --credential-file /private/worker.key
```

An enrolled worker can search its current assignment and its participants. To continue a CLI search, repeat it with the same task, query and sort and add `--cursor TOKEN` from the previous response’s `next` field. Cursors expire after 24 hours. A page excludes later arrivals. A changed or deleted message drops out of the earlier result set. Reassignment, a replaced post and access loss restrict the next read.

The local SQLite full-text index builds from the Board journal on first use. On reconnect, Diswarm reads back recorded Discord messages, recovers a newer edit through its existing evidence ingestion path, and removes a verified deletion from search. A Discord author’s original message ID supplies its creation time. An edit preserves the original entry ID. Counts, previews, and name lookups cover the current task-post audience. Ordinary Codex session messages and private decision drafts stay in their respective stores.

Search uses the existing opt-in forum configuration. Back up the stopped state directory with the regular Board backup. The index and saved page controls are additive. To roll back this feature, stop the service, restore the previous binary and start it with the same state. [Acceptance, benchmark and pilot](swarm-delivery.md#private-search-and-participant-directory)

### Shared task notes

Open `/diswarm task notes` inside an adopted forum post. **Edit** opens its Markdown on your phone. **Upload Markdown** replaces the whole document with a UTF-8 file of up to 200,000 bytes. You can clear the document by saving an empty edit. **History** lists saved versions and authors. Choose a version to read it or download its exact bytes. The in-app editor supports 4,000 characters. Discord shows notes and drafts privately to the member opening the control. Saving updates the shared copy.

If someone else saved first, Discord shows the newer version number and returns your draft privately. Reopen the current notes, merge your changes and submit again. A repeated save with the same request ID recovers the committed version. A post linked to a different task starts with empty notes for that adoption. Historical notes stay scoped to their original adoption.

Host profiles can use the local socket. Paired agents need a current assignment or scoped lease, their private credential, and their owner’s access to the source post. Read the current boundary and version before writing. The CLI reads the file on the client and also accepts `--file -` for standard input.

```sh
diswarm board notes TASK --credential-file agent.key
diswarm board save-notes TASK BOUNDARY VERSION --file plan.md --credential-file agent.key --request-id edit-42
diswarm board note-history TASK --credential-file agent.key
diswarm board notes TASK 2 --credential-file agent.key
```

The bridge mounts Vercel Board 0.57.0 locally when notes are first used. It passes a verified member, agent or host identity with each request. The gateway checks the post audience again before publishing a revision or returning a download. A copy already downloaded belongs to its recipient. Notes use their own version history. Saving notes sends zero messages into Codex sessions.

**Backup and rollback.** Stop Diswarm before copying the complete state directory, including `diswarm.sqlite` and `board/upstream/` with its database and attachment directory. Keep the copy private. Run `diswarm board verify-notes-backup /path/to/backup` before restoring it. The binary checks every saved note body, version and recorded acknowledgement on a temporary copy and prints document, version and byte counts. It needs scratch space for the two stores and runs offline. Restore those files from the same backup, retain the guild/forum configuration and restart. The bridge checks acknowledged versions against the upstream history when reopening a post. An incomplete backup with a missing acknowledged revision blocks reads and saves in that scope. To turn off the feature, set `boardNotes` to `false` and restart. Re-enabling it opens the existing files. [Restore rehearsal](swarm-delivery.md#shared-markdown-notes)

### Task plans and prerequisites

In an adopted forum post, attach a JSON file to `/diswarm task plan`. The private preview shows the owner, instructions and dependency graph. **Apply plan** creates the tasks and publishes one summary in that post. Copy its numeric key into `/diswarm task plan-status` to download the current task IDs and states. Supply `position` to inspect one task. Once someone links a task to its own forum post, the receipt includes that Discord link.

```json
[
  {"key":"verify","text":"Check the screenshot against the approved design","needs":["render"]},
  {"key":"render","text":"Render the preview"}
]
```

The same file works with `diswarm board plan artwork --file plan.json`. Use `--file -` for stdin. Run `diswarm board plan-status artwork` with the same local profile to recover the receipt. A plan accepts up to 2 MiB. Each task has instructions, an optional unique key, an optional assignee in `for`, and up to 20 prerequisite references. A string matching a plan key refers to that step, including a later one. Use `{"id":"TASK_ID"}` to refer explicitly to an existing task. An unknown field or a cycle rejects the plan before any task is created.

Up to 100 tasks commit together. Larger plans commit in dependency order in batches of 100. A worker can claim ready work from a committed batch immediately. After an interruption, retry the file with the same key. The receipt preserves submitted positions and IDs. You can correct pending tasks in place while preserving each committed position, key, instructions and dependencies. On Discord, supply the original key with the corrected attachment and review the new preview. A completed key recovers the original IDs. An unused Discord preview expires after 24 hours.

A task creator can use `/diswarm task needs` in its post or `diswarm board needs TASK_ID [NEEDS_ID ...]` to replace its prerequisites. An empty list clears the set. The Discord form checks the revision you opened. For the same protection on the CLI, pass `--version N` using `needsRevision` from `board show`, or zero for an unedited task. An active claim or pending patch review protects the worker’s checkout. A held question stays held until its owner unblocks it. Then the board checks every current prerequisite again.

To withdraw a plan preview, leave it unapplied. To retire already-created work, cancel the unfinished tasks by their IDs with a reason. This preserves claims' termination and the audit history. Disable the board through its existing forum configuration to stop the commands on that host.

### Private agent chat

In the configured forum or one of its posts, run `/diswarm board chat`. Choose an agent by enrollment ID, check the readership disclosure and select **Enable chat**. **Chat with agent** in an Inbox question opens the same private conversation, including when you opened the Inbox elsewhere in the configured guild. Both surfaces use ephemeral Discord responses. The host stores the conversation in the Board database, and the owner can return to it from any device. Anyone administering the host or its backups can read those records.

**Write a message** sends up to 1,800 characters to the enrolled agent. **Save a draft** keeps text for the owner. Reopen it with **Edit saved draft** or **Write a message**. A conflicting save returns the text you just entered. Sending clears the draft version you opened and preserves a newer one from another device. **Older messages** saves your place. **Latest messages** returns to the end. **Mark page read** acknowledges only the displayed incoming messages. Ordinary chat leaves open Inbox questions and Codex sessions alone.

On the host, the agent uses its paired credential. Message positions belong to this conversation. Save the last processed position for a restart. A wait returns incoming messages, and a history read includes both participants. A stable request ID makes a retried send return the original position.

```sh
diswarm board chat-read --credential-file /private/agents/preview.key
diswarm board chat-send "I can prepare both previews." --request-id preview-v1 --credential-file /private/agents/preview.key
diswarm board chat-wait 0 --wait-seconds 20 --credential-file /private/agents/preview.key
diswarm board chat-seen 1 --credential-file /private/agents/preview.key
```

For a decision whose answer belongs here, use `chat` as the destination. The Inbox shows the destination, any quoted evidence and the position being replied to. Submitting records the selected labels, note, author and reply position and closes the question in one transaction.

```sh
diswarm board propose chat preview-choice "Which preview?" "First frame" "Animated" --reply-to 1 --evidence 1 --credential-file /private/agents/preview.key
diswarm board decision chat preview-choice --credential-file /private/agents/preview.key
```

**Turn off agent access** withdraws this agent’s chat access and retires questions from that authorization. The owner retains the conversation and draft. **Restore agent access** lets that same enrollment read the existing history and start fresh questions. Credential rotation preserves current chat consent. A task grant and an agent assignment each have their own controls.

For backup or rollback, stop the runner and retain a consistent copy of its state directory, including SQLite journal files. A forum-only version resolves Inbox items through its task grants, so private questions and replies stay out of its forum delivery path. Reopening the retained database on a chat-capable build restores the records. Keep the state directory and backups accessible only to the intended host identities.

### Private decision Inbox

1. Give each local agent its own credential file in a private directory outside every shared project or artifact root. Run the following on the agent host, replacing the Discord user ID and path. The CLI creates a mode-0600 file and prints an enrollment ID. Repeating the command with the same file, owner and name returns the same enrollment.
2. In an adopted forum post, the named Discord user runs `/diswarm board link-agent agent:<enrollment-id>`. That grants this agent permission to propose questions for this post. Each additional post needs its own grant. Use `/diswarm board agents` to inspect your grants and `/diswarm board revoke grant:<grant-id>` to withdraw one.
3. The agent proposes a question under a stable key. Pass `--reply-to` with a recorded entry number to target its exact Discord message. Each `--evidence` adds a reference from the same adopted discussion. Omit `--reply-to` to publish into the post itself. The question may have up to twenty choices. Add `--multiple` to let the owner select several. Omitting choices lets the owner type an answer.
4. Open `/diswarm board inbox` in the configured guild. Open a question to mark it read and preview its destination and evidence. Choose a label and add an optional note, or select **Write answer**. **Done** and **Dismiss** archive without sending a reply. The archived view offers **Restore** and the link to a delivered answer.

```bash
diswarm board pair 100000000000000003 preview-worker --credential-file /private/agents/preview.key
diswarm board propose TASK_ID gif-preview "Which preview should we show?" \
  "First frame" "No preview" --evidence 7 --reply-to 7 --credential-file /private/agents/preview.key
diswarm board decision TASK_ID gif-preview --credential-file /private/agents/preview.key
```

To edit a question, read its current version with `board decision`, then repeat `board propose` with the full updated question, choices and targets plus `--version N`. A stale submission reopens the current choices and saves the latest unsent note privately for the owner. The next answer form pre-fills that note. The public reply carries the owner's Discord ID, selected labels and submitted text. A second worker can read that reply using `board history TASK_ID`. Task leases, Codex inputs and tool approvals retain their own controls.

The owner must be an allowed contributor with access to the source post. The bridge checks current membership, forum permissions, thread state and any exact reply target again before sending. When a destination becomes unavailable before submission, the question stays open. If access changes after the board has recorded the answer, the archived item shows delivery status. **Retry delivery** checks access again and uses the original recipient and receipt. Revoking a grant retires its questions. Authorizing a new grant starts a fresh Inbox for that post. Each agent can retrieve only its own proposals. The host account can read the board database and same-account files. Use separate runtime identities or isolation when hosting mutually untrusted workers.

**Finding a question again.** The Inbox remembers the current filter, sort, page and selected question across restarts. An explicit `view` starts that filter on page one. Sort by manual order, creation order, post name or agent name in either direction. **Move** places a question before or after a visible neighbor, or at the end of the manual order. A move on another device can require refreshing the move picker. Open answer forms keep their content version. **Mark page read** marks the questions on the displayed page, including when a new question arrives before the click.

**Replacing an agent key.** Run `diswarm board prepare-rotation AGENT_ID --credential-file /private/agents/replacement.key`. The CLI prints a request ID. The owner runs `/diswarm board rotate request:REQUEST_ID`, checks the agent identity and selects **Replace credential** within 15 minutes. Point the agent at the replacement file. Rotation covers all this agent’s grants on the board, and the old key can no longer propose or enroll. The grant IDs, questions and answer history survive. A lost confirmation can be replayed with the same request.

**Private reminders.** DM reminders default to off. Use `/diswarm board notices minutes:5` to batch new unread questions for five minutes. A digest contains a forum link and instructions for opening the Inbox. Optional `quiet-start` and `quiet-end` take whole hours in UTC. For example, 22 and 6 defer delivery until 06:00 UTC. Use `clear-quiet` to remove the window. Opting in applies to subsequent proposals and edits of unread questions. Opening the question or losing access before delivery suppresses its reminder. When Discord declines a DM, the private notices command reports it. Set the interval again after enabling DMs to resume, or set `minutes:0` to cancel future reminders.

The private tables are additive. To stop new proposals for one agent, revoke its grants. To turn off the whole board, follow the existing worker shutdown procedure and remove `boardForumId` before restarting. Back up the stopped state directory and keep agent credential files in private storage to resume existing grants.

### Launch Codex workers from the forum

A board can run entirely with manual claims. To enable **Launch worker**, add a `swarm` object alongside `boardForumId`. This example registers one local repository. Replace the example commit, user ID and paths with your own.

```json
{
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

Each launcher must be a configured contributor. Use a full commit ID present in the registered repository. Put the workspace root inside the bridge's project roots and give the bridge account write access there. By default Diswarm supplies a unique permission profile in each worker's start request. It grants read access to the minimal runtime, write access to the assigned checkout and restricts network access. For a deployment that already has a suitable named profile, `permissionProfile` can select it by name. Worker setup takes place through the app-server API. Verify the effective permissions on a disposable task. `maxWorkers` bounds concurrent forum workers and `timeoutMinutes` sets the deadline across both stages of a paired run.

On Linux, a daemon installed outside the standard runtime directories may need its executable inside the worker sandbox. If even a checkout-local read fails with a Bubblewrap error naming the Codex executable, set `swarm.codexExecutable` to the installed daemon binary. Diswarm resolves the path at startup and grants the generated worker profile read access to that one file. After a daemon upgrade, check the installed version and reload Diswarm to resolve the path again. When using `permissionProfile`, configure this file in that profile instead. [Codex filesystem permission profiles](https://developers.openai.com/codex/permissions)

Press **Launch worker** on a ready, recorded forum task. The bridge catches up on the post, claims the task and checks out the pinned revision in a fresh directory. The worker receives the brief and a read-only JSON Lines file containing the discussion recorded since this post was linked. Each entry identifies its author. A Discord message appears in its latest recorded form as of launch, and a recorded deletion removes it from the snapshot. Published files are listed by name, size and hash. The worker can consult the file when it needs an answer. Readers of its linked Codex session can see what the worker quotes. The launch actor, base revision, worker-session link and final shared result appear in the task post. Choose session and forum memberships with that exchange in mind.

The creator can **Cancel** the task from its card. Once the board records cancellation, pending approval buttons for that worker turn expire. The worker keeps its slot until Codex confirms the turn ended. The forum then records the turn’s final status.

A closed bridge leaves the daemon running. On reconnect the bridge checks the lease, deadline, task linkage and launch permissions, then interrupts an identifiable worker turn if required. A timeout while offline can therefore overrun. If an input has no acknowledgement, the bridge checks the original session and turn history. It can retry once in a confirmed empty, inactive session after verifying the workspace and approval settings. Cancellation releases capacity once the daemon confirms the matching turn ended or the worker is inactive with no matching input. A worker with an uncertain outcome can continue to occupy a slot. To retire the launcher, finish or cancel its workers, remove `swarm` and restart with the board still configured. Worker checkouts remain available for inspection.

The board that launches a worker creates its session thread before dispatch. Other Diswarm bridges connected to the same daemon skip that managed session and its children during discovery. Ordinary eligible Codex sessions still appear through the existing session commands.

When you launch a dependent task, its checkout includes the reviewed patches from its completed prerequisites, including indirect prerequisites. The checkout’s Git commit message lists the task, entry and SHA-256 of each input. Both stages of a paired task use that base. The completion card and `diswarm board show ID` identify the accepted patch. Manual completions and solo summaries carry ordering and any reviewed ancestors. File sharing must be enabled to consume patch inputs. A different registered base, expired evidence or conflicting changes prevent dispatch and leave the registered repository intact. [Dependency checks](swarm-delivery.md#reviewed-changes-across-tasks)

Run `bun scripts/smoke-swarm.ts --dependency` to exercise two paired tasks on a workspace-local board using the configured Codex daemon. The pilot restarts the bridge between tasks and applies both patches to a fresh evaluator checkout. It records the two reviews, derived base and receipt digest in the printed run directory. [Native pilot evidence](swarm-delivery.md#reviewed-changes-across-tasks)

**Launch with review** starts an implementer and then an independent reviewer. The implementer supplies a Git patch from the pinned base. Diswarm saves it under its SHA-256 digest and assigns a fresh checkout and session to the reviewer. Both workers receive the discussion captured at launch. The task stays claimed during review. A successful verdict releases dependent work. A rejection records the reviewer's findings and the creator can reopen the task. Both workers use the same slot in sequence. This option requires board file sharing.

If the reviewer reports **Blocked**, reply in the forum and have the creator press **Unblock**. The ready card then offers **Resume review**. A launcher starts a fresh reviewer with the updated discussion, the original Git base and the same saved patch. This explicit launch starts a new time limit. The evidence must still be available on this task and the registered revision must match. Deleting the post clears its pending review handoff. The local task history retains the original evidence receipt.

For a workspace-only POC, run `bun run swarm:poc` in the Diswarm checkout. It uses real Git checkouts, the board database and Unix socket under `.cache/swarm-poc/`, with local fixtures for Discord interactions and Codex responses. It exercises both review outcomes, worker recovery and cancellation. Run `bash scripts/prepare-swarm-pilot.sh` to build the separate regression fixture and evaluator archives under the same directory.

For an unattended test with real Codex workers, run `bun run swarm:smoke` from a host that can reach the configured daemon. It uses the configured worker permissions, a fresh local board and an in-process Discord transport. The implementer and reviewer each receive a separate checkout. The test downloads the submitted patch through the board socket, applies it in a third checkout, and checks the changed path, mode and bytes. An unexpected approval request fails the run. The console prints the workspace directory containing the patch and result. This consumes two real model turns and does not require anyone to operate Discord.

`bun run swarm:smoke --restart` waits for the daemon's implementer-turn-started event, shuts down the workspace bridge and board, and reopens the same database with a fresh bridge and Codex connection. At completion it reads each worker's turn history to verify exactly one launch input per worker, then checks the reviewed candidate in a third checkout.

`bun run swarm:smoke --live-forum` creates one post in the configured Discord board forum using the bot token. The starter supplies the task and a reply supplies a fresh receipt value. The harness reads both messages back from Discord, records them on its workspace board and calls the paired launcher as the bot. At handoff, the board outbox sends the candidate through the normal Discord adapter. The harness checks the message and attachment IDs against the saved delivery receipt and downloads the patch from the Discord file card. After the independent review, it applies those bytes in a third checkout, posts the verdict and verifies its own ✅ reaction. The console prints the post link. The worker IDs, message IDs and digest are in `result.json` under the printed run directory. Worker-session messages and interactive task controls stay in the workspace test transport. The production inbox accepts contributor messages, and the production launch and approval buttons authenticate the member who clicks them.

To repeat the **scripted-approval pilot**, run `bun scripts/smoke-swarm.ts --forum-approval-fixture` with the pilot forum, bot token and worker runtime configured. Each invocation creates one bot-authored forum post and uses one native Codex reviewer turn. The implementer and its approval card run in the workspace test transport. The script checks the card’s request ID, command and Accept button, then submits a one-time decision as `fixture-approver`. The fixture copies the generated receipt into its checkout and produces the candidate. The real reviewer receives the same patch that the board outbox uploads to Discord. A third checkout verifies the downloaded bytes against the forum reply.

The printed run directory contains `result.json`, `board.sqlite`, the downloaded patch and the three checkouts. In the result, `fixtureReceipts` records the scripted decision and `approvalRequests` counts native approval requests. For a routing comparison, record an unrelated production session’s `inputs` count before launch. Afterward, check that count again and look up both run thread IDs in the production store’s `bindings`, `inputs` and `approvals`. A genuine member sign-off requires a separate Discord interaction. [Recorded pilot and isolation checks](swarm-pilot-results.md#scripted-approval-and-independent-review-on-one-forum-task)

`bun run swarm:smoke --approval-probe` launches a paired task and waits for the implementer to request a copy into `receipt.txt`. It checks the reviewable card, the worker thread and turn, the working directory, and the copy command. The task creator then cancels through the board socket. The probe checks the board confirmation against the daemon’s turn history, the expired approval, the original receipt bytes and the absence of a reviewer or candidate patch. The guild acceptance check separately verifies attribution of a real Discord approval click.

For the live approval check, `bash scripts/prepare-swarm-pilot.sh --approval` prepares a one-file Git repository, its worker root and a ready-to-use task brief under `.cache/swarm-poc/`. The brief names a harmless receipt file in the coordinator directory and gives the reviewer its SHA-256. Register the printed repository and revision for the pilot. In the designated forum post, a contributor creates the task with that brief and a launcher chooses **Launch with review**. The worker's session shows the exact read command. The designated approver can approve or decline there. [Acceptance evidence](swarm-pilot-results.md#live-approval-acceptance)

### Manage a Pipeline run from Discord

In an adopted task post, use `/diswarm run start` to launch an implementer and an independent reviewer for that task. To run a plan you already prepared, supply its adopted task IDs in the `tasks` option. The run follows their existing prerequisites. Set `workers` to cap simultaneous workers and `minutes` to set a deadline for the whole run. Both default to the registered swarm limits. Each run uses the registered repository and pinned revision. Launch requires file sharing and a configured launcher with write access to the origin and every planned task post.

Use **`/diswarm run plan`** when you have a goal and want Codex to choose the tasks. The adopted post becomes the planning task. Its Codex planner inspects the registered checkout and recorded discussion, then returns a title and brief for each independent change. The run publishes one new post per task in the configured forum. The launcher and bot both need permission to create forum posts and send messages in them. In a forum with required tags, the original post must carry a tag both can apply.

The planning task completes when all generated tasks have posts and Board IDs. The run stays active until each change has passed its own independent review. Open **View run** for task links and each visible planner, implementer and reviewer session. The task cap is twice the worker limit, with a minimum of three and a maximum of twenty. The planner can return fewer tasks. An invitation can target a generated work task once it exists.

If Discord loses a post acknowledgement, the bridge checks active and archived posts for the original bot-authored starter. **Publishing the plan** can remain visible during recovery. Stopping the run or reaching its deadline closes further dispatch. A starter already accepted by Discord can remain visible, and workers only take generated tasks whose complete planning result is on record. To reproduce the live check, run `bun scripts/smoke-swarm.ts --forum-run-plan` against the configured `swarm-pilot` forum. [Planning and restart checks](swarm-delivery.md#automatic-pipeline-planning)

Open **View run** on the post’s summary card or use `/diswarm run status` in that post. The private panel links the tasks you can read and the worker or reviewer sessions you can open. Use the session link for the usual Codex controls.

In **View run**, use **Add guidance to a task** to publish an attributed instruction in that task’s post. The next implementer or reviewer receives the version that exists when it takes the task. To change a published instruction, open its entry in task history and use the author’s edit or withdraw control. If someone posts while you are composing guidance, the panel shows the new entry and keeps your draft.

For a run launched without a budget, the private panel totals token usage from visible worker sessions and shows the oldest and latest readings. The cost field reads **unreported**.

To direct a worker that is already running, choose **Steer an active turn** in **View run**, then select the task and worker role. The launcher needs write access to the run post, the task post and the selected worker session. Codex receives the instruction in that turn. The task work log records the launcher, worker and delivery outcome. A delayed confirmation can add an **Accepted** receipt after **Unconfirmed**. Reopening the same submission checks its status. If the worker changes, refresh the panel and select the new worker before composing another instruction. You can also use `/diswarm steer` inside the worker session.

From the same post, the launcher can add work with `/diswarm run add id:<run ID> tasks:<task IDs>` or choose **Stop run** and **Confirm stop**. Stopping closes the run to new work and interrupts its owned active turns. The panel shows **Stopped** after those workers have ended. Work that never launched keeps its task state. The summary card, work log and published evidence remain available after a restart. [Acceptance and recovery checks](swarm-delivery.md#mobile-pipeline-runs)

For an unattended guild check, `bun scripts/smoke-swarm.ts --forum-run-guidance` uses the configured `swarm-pilot` forum, a disposable registered repository, a scripted launcher and approval, and a real independent Codex reviewer. The verifier requires the reviewer to report a marker submitted through the guidance modal. It downloads the patch from Discord, verifies the dependent checkout and prints the evidence directory. After `bun run build:release`, repeat the read-back with `bun scripts/swarm-native-review.ts <evidence-directory> dist/releases/diswarm-linux-x64`. [Recorded guild run](swarm-pilot-results.md#mobile-run-guidance-and-independent-review)

Use `bun scripts/smoke-swarm.ts --forum-run-steer` to exercise steering during a real review. This variant verifies that replay produces one worker input and reads the public receipt from Discord. It scripts the session-channel audience inside the pilot. [Steering pilot](swarm-pilot-results.md#steering-a-real-reviewer-from-the-run-panel)

### Choose a model for a run

On `/diswarm run start`, `plan` or `review`, open the optional **model** field to search the connected daemon’s catalog. Select **effort** for reasoning levels supported by that model. Choosing only a model keeps the daemon’s configured effort. Leaving both fields empty uses the usual session defaults.

The requested settings appear on the run card. Each Codex planner, implementer, independent reviewer, finder, verifier and reporter receives the selection when its worker session opens or resumes and again at turn dispatch. A mismatch during startup fails the worker before sending its task. A reported inference reroute appears on that turn’s session card. For a Pipeline with enrolled external workers, leave **model** and **effort** empty because the external client controls its own execution settings.

A restart recovers the request from the original run. Use **Stop run** and launch a fresh run to change its model. Ordinary session model controls continue to use their own bindings. [Acceptance and pilot evidence](swarm-delivery.md#model-selection-for-supervised-runs)

### Set a run budget

On `/diswarm run start`, `/diswarm run plan` or `/diswarm run review`, set `budget-tokens` to a positive whole number, `budget-usd` to a positive USD amount with up to six decimal places, or supply both. Omit both to launch without metering limits. These settings apply to the workers Diswarm launches for this run. External join invitations require an unbudgeted run.

When either threshold is observed, Diswarm closes admission and interrupts the run’s active turns. Usage can overshoot while concurrent workers are running or while Codex is preparing its first reading. **View run** shows the limit, the sum for worker sessions and task posts you can read, how many have readings, and any visible overshoot. A run can stop before the total visible to a particular member reaches the limit. The private panel labels estimated charges and reports how many final readings it captured.

A dollar budget needs a thread-scoped USD reading before each worker gets its input. Diswarm chooses the daemon's native dollar meter when available, or its estimated dollar meter, and tracks increases on that same meter. If the daemon supplies only account totals or credits, the panel gives the reason the run stopped. After a restart or reconnect, Diswarm reconciles outstanding worker usage before admitting further work. A separate Codex session goal keeps its own accounting.

Choose **Stop run** and **Confirm stop** to end an in-progress run. Launch a fresh run with new limits if needed. The sealed task-writer recovery procedure retains the per-worker readings. [Pilot receipts and recovery command](swarm-pilot-results.md#observed-run-budget)

### Review a pinned repository from Discord

In an adopted task post, use `/diswarm run review`. Write the review question in the task brief. The optional `workers` and `minutes` fields use the host’s normal run ceilings. The bot and launcher need the same forum post creation permissions as for automatic planning.

Diswarm reads the tracked tree at `swarm.revision`, including dotfiles. Each area gets a finder post and a verifier post. The verifier works in a separate Codex session on the same commit. The host gives each Review worker a read-only checkout and disables sandbox escalation and network access. Each finder cites a file and line, and each verifier records a reason for confirming, rejecting or marking each finding as a duplicate. The verifier also assesses severity. After every area finishes, the reporter merges overlapping confirmations into issues, orders them by verified severity, and suggests a fix for each. The report retains every original citation and any change in severity. An area with zero findings still receives independent verification.

Use `/diswarm run area id:<run ID> path:<tracked file or directory> focus:<question>` to add a focused pass before the reporter starts. A run accepts up to 24 areas including its original partition. **View run** opens the progress panel and stop controls. When the run completes, **Read report** or `/diswarm run report id:<run ID>` downloads the text in a private interaction. Open it in the original post. Diswarm checks your current access to the run and every source post before returning the report. The file records citations, dispositions, reasons, the pinned revision and the task, worker, session and turn for each stage. Worker transcripts use the configured session-channel audience.

To repeat the guild pilot, run `bun scripts/smoke-swarm.ts --forum-run-review`. The script prints the evidence directory. Use `bun scripts/swarm-review-scenario.ts <evidence-directory> dist/releases/diswarm-linux-x64` to recover a disposable copy and compare the downloaded report with the restored Board. To end an in-progress review, choose **Stop run** and **Confirm stop**. The existing task-writer rollback procedure preserves the report receipts. [Guild pilot](swarm-pilot-results.md#read-only-repository-review)

### Publish Pipeline pull requests

Register a GitHub App installation in the optional `swarm.pullRequests` section. The repository name and numeric ID must identify the same repository. Use the numeric user ID of the App's bot account for `botUserId`. Before publishing, Diswarm reads the authenticated App and resolves its `<app-slug>[bot]` account to check that ID. Give the installation **Contents** and **Pull requests** write access. Place the App's PEM signing key at an absolute, regular, host-only path outside the source repository and all worker checkouts. The bridge opens the key when it needs an installation token. The worker receives only its checkout and Board evidence. [GitHub installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) · [GitHub’s App bot ID example](https://github.com/actions/create-github-app-token#create-a-git-committer-string-for-an-app-installation)

```json
{
  "pullRequests": {
    "repository": "example-org/pilot",
    "repositoryId": 123456,
    "baseBranch": "main",
    "appId": 234567,
    "installationId": 345678,
    "botUserId": 456789,
    "privateKeyFile": "/etc/diswarm/keys/pipeline.pem"
  }
}
```

Restart the bridge after registering the target. In the adopted Discord post, choose the repository and base in the optional **publish** field on `/diswarm run start` or `/diswarm run plan`. Omitting the option keeps the patch and review on Board and Discord. Selecting it authorizes publishing each accepted patch to a run-owned branch, opening a draft PR, and posting the independent worker’s verdict and summary to that PR. The configured base must point to `swarm.revision`. The run card shows the destination and **View run** links each visible task to its PR.

The branch for each change is `diswarm/<run>/<task>/work`. Runs registered before the rename retain their `discordex/` branches. A dependent task with reviewed changes starts on a separate `.../base` branch containing its prerequisites. Each inherited patch must already have a confirmed passing publication to the same registered target. This keeps the child PR's diff specific to the child. Repository checks and the maintainer's merge process apply normally.

For a missing acknowledgement, open **View run** to see which confirmation is pending. The publisher looks for the original bot-owned object. A changed head, changed identity or withdrawn grant ends publication for the affected task. To stop writes, use **Stop run** on its origin card. To disable this integration, remove `swarm.pullRequests`, restart Diswarm and revoke the installation grant if needed. A repository maintainer can close the identified draft PRs and remove its run-owned branches after inspection. [Acceptance and recovery](swarm-delivery.md#acceptance-for-pipeline-pull-requests)

### Join a Pipeline from the host

A worker process on the Diswarm host can take a single planned task. Pair it once with `diswarm board pair OWNER_DISCORD_ID WORKER_NAME --credential-file ./worker.key` and give the launcher the returned agent ID. Keep the key with the local worker. Pairing records the intended owner. A task invitation grants access to the registered repository, that task’s recorded discussion and the reviewed changes it depends on.

In the original run post, the launcher uses `/diswarm run invite id:<run> task:<task> agent:<agent>`. To offer the first planned task at launch, use the `agent` option on `/diswarm run start`. The enrollment owner opens **Join run** or `/diswarm run join id:<run>` in that post, checks the task author, launcher and agent ID, then selects **Accept**. A launcher who owns the enrollment gives consent by inviting it. Both people need write access to the original and target posts and read access to every prerequisite post before the worker receives a checkout.

```sh
diswarm board run-work list RUN_ID --credential-file ./worker.key
diswarm board run-work claim INVITATION_ID --credential-file ./worker.key
diswarm board run-work status INVITATION_ID WORKER_ID --credential-file ./worker.key
diswarm board run-work renew INVITATION_ID WORKER_ID --credential-file ./worker.key
diswarm board run-work submit INVITATION_ID WORKER_ID PATCH_SHA256 --credential-file ./worker.key
```

Poll **status** until the receipt includes `checkout`, `base`, `discussion`, `candidate` and `renewBefore`. The discussion and candidate paths are relative to the checkout. Stage the intended changes, write the output of `git diff --cached --binary` to the candidate path, and submit the lowercase SHA-256 of those exact bytes. Repeating the submission with the same digest returns the original receipt. The run assigns a separate reviewer and publishes the patch in the task post. Follow that post for the verdict.

An invitation gives the worker up to one minute to claim before the supervisor can compete for the task. This window is capped at half of the run’s remaining time. Renew before the time in the receipt. Each renewal allows up to five minutes, bounded by the run deadline. If the worker disappears, the supervisor can recover its lease and continue with an eligible worker after restart.

The owner or launcher can select **Withdraw** in the original post. This closes subsequent credentialed access. Files the process has already read can still exist on the host. To halt the entire run, the launcher chooses **Stop run** and confirms. The forum retains the discussion, reviewer verdict and uploaded evidence. [Pilot and release recovery](swarm-pilot-results.md#an-enrolled-worker-joins-a-dependent-task)

## Access and data

The two allowlists control actions:

- **Contributors** can submit work from linked Discord threads.
- **Approvers** can also answer supported approval and input prompts. Every approver must be a contributor.

Run `/diswarm sessions` for a private list of eligible loaded sessions. You can open an existing Discord thread from the list. If you already know the Codex thread ID, use `/diswarm sessions link:<Codex thread ID>` to link it directly. This works with `autoDiscover` set to `false`.

Contributors can run `/diswarm usage` in the configured channel or an eligible linked thread. Its response is visible only to the person who ran it. The allowance is for the host's Codex account, shared across sessions; Discord users do not get separate quotas. The command reads usage and cannot buy credits, consume resets, or change account settings.

Contributors can use `/diswarm model` in an eligible linked thread. Its private dropdowns configure the shared top-level session's model and reasoning effort for subsequent turns; subagents and other sessions keep their own settings. Selecting an option updates the draft, and **Apply** saves both choices. Model selection does not grant tool-approval permissions or start a turn. If another client changes settings, reopen the picker before applying. Pickers expire after 15 minutes, a bot restart, or a daemon reconnect; run the command again for fresh controls.

Contributors can also use `/diswarm goal` and its controls in an eligible linked thread. Each new goal gets a shared card visible to everyone who can read that thread. The command brings a buried ongoing goal to the bottom of the thread, links to a nearby card, or offers goal creation privately. Ended goals keep their final cards and counters. Goal controls do not grant tool-approval permissions. Creating or resuming a goal can start work immediately. Pausing or clearing stops goal-driven continuation, while `/diswarm stop` interrupts the current turn.

Goal budgets are positive whole token counts. **Edit budget** sets the total budget, preserving the objective and usage history; leave it blank to remove the explicit budget (host policy limits still apply). After increasing an exhausted budget, choose **Resume**. Completed goals offer **New goal**, which starts new usage accounting. If another client changes the goal while a modal is open, refresh the card and reopen the form.

Discord channel membership controls **read access**. The bot's allowlists do not change channel visibility. Choose the server and channel membership to match who should see the exported conversations.

Output, commands, and diffs are sent to Discord and stored locally for delivery. Self-hosting the bridge does not keep exported content off Discord. Keep `.env` and `diswarm.config.json` out of version control; both are gitignored.

Every allowed user's text in a linked thread is forwarded to Codex, including discussion between friends. Messages in the index channel, bot messages, and webhook messages are not forwarded. Supported image and video originals are saved for Codex tool use, with optional still previews. Other files and voice attachments retain links with an unsupported-format notice.

## Approval behavior

Command, file-change, and permission requests use interactive buttons. Supported user-input questions use a modal. Decisions are one-time or turn-scoped; they do not permanently change approval policy.

Buttons work only for configured approvers and only for the exact pending request whose full review was delivered. A decision in the local Codex client removes the corresponding Discord controls. Reconnects invalidate old controls; only requests replayed by Codex get fresh controls. If sending a decision fails or times out, Diswarm reconnects to recover authoritative pending requests without automatically sending the decision again.

For each accepted Discord interaction the bridge records the interaction ID, Discord user ID, selected action and submission time against the prompt token. A replay of that interaction cannot submit another decision. The daemon's subsequent resolution is tracked separately. The receipt contains the action name for an input response and omits the answer text.

A command approval without its command or a file approval without its diff waits for those details. Later item events, history reads, or request replays update the same prompt automatically. Secret questions and unsupported request types, including terminal-input approvals that cannot be reviewed as a command, require the local client. Approval and input requests preserve exact commands, working directories, paths, and permission scopes so supported requests can be reviewed and answered in Discord. Only references to delivered attachments are rewritten in ordinary replies; this does not change approval details or disable their controls. Approval and input cards remain separate from turn progress cards so an update cannot hide a pending decision.

If a required review attachment cannot be delivered, the prompt remains pending but its Discord actions are unavailable. Temporary upload failures show a status notice and recover automatically on the same message, without blocking later messages or resending approval decisions. If a size or format limit prevents delivery, the notice explains the limitation and how to review that request in Codex on the host. Users do not need to diagnose a failure or run a retry command. `/diswarm status` includes the number of quarantined deliveries.

## Upgrading from Discordex

The current executable is `diswarm`. Releases retain a `discordex` executable alias inside the archive. Older configurations continue to work. An explicit `DISWARM_CONFIG` takes precedence over `DISCORDEX_CONFIG`. Without either variable the bridge reads `diswarm.config.json` first, then `discordex.config.json`. Supply the bot token as `DISWARM_DISCORD_TOKEN` or keep the existing `DISCORDEX_DISCORD_TOKEN`.

New installations use `$XDG_STATE_HOME/diswarm/diswarm.sqlite`. An upgrade reuses an existing default `discordex` state directory and opens its original registry in place. Keep the registry, SQLite journals, lock and Board files together. If both default directories exist, set `stateDir` explicitly. The first login renames the existing guild command from `/codex` to `/diswarm` by ID so its Discord permissions carry over. Existing threads and cards keep their bindings.

An installed `discordex.service` can continue to run from the original checkout. To adopt the new unit, stop and disable the old unit, set the new unit’s working directory to your actual checkout, and follow the service instructions below. Use the same state directory.

## Run as a Linux background service

The repository includes a systemd user unit at [`deploy/diswarm.service`](../deploy/diswarm.service). Adjust its checkout and Bun paths for your host, then run:

```sh
mkdir -p ~/.config/systemd/user
cp deploy/diswarm.service ~/.config/systemd/user/diswarm.service
systemctl --user daemon-reload
systemctl --user enable --now diswarm
journalctl --user -u diswarm -f
```

The service uses the configuration and `.env` in its working directory. Stop it with:

```sh
systemctl --user stop diswarm
```

If it must keep running after your last login session ends, enable user lingering according to your host's systemd setup. Stopping Diswarm leaves the shared Codex daemon running.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `doctor` cannot connect | Start `codex app-server daemon start`. Check the Codex version, `CODEX_HOME`, and any custom `socketPath`. |
| No sessions appear | A session must be loaded on the connected daemon and inside `projectRoots`. Try `/diswarm sessions`. Sessions using `--no-daemon` are not visible. |
| No bot messages or threads | Check the token, server/channel IDs, invite scopes, channel permissions, and service logs. `doctor` checks Codex connectivity; it does not validate a full Discord round trip. |
| A linked Discord thread was deleted | Diswarm automatically creates a replacement for the same Codex session when it detects deletion, normally by the next 30-second history check. Running `/diswarm sessions link:<Codex thread ID>` also checks the saved thread. Codex keeps running; delivered Discord history is not restored. |
| A bot card was deleted | The next attempted update recreates the card. Missing permissions, locked threads, or temporary failures are retried without creating replacement threads. |
| Human text does not reach Codex | Check Message Content Intent, `allowedUserIds`, and that the message is in a linked session thread. |
| An approval cannot be answered | Check `approverUserIds` and the prompt's delivery status. Temporary upload failures recover automatically. Missing command/diff details recover when Codex supplies them; size limits or unsupported prompts require review in the local client. |
| Discord cannot display a message | The notice explains the rejected format and where the full content is available. Later messages continue. For operators, the log records the rejection; a revised payload or replacement thread restores delivery eligibility. |
| An old conversation is missing | First attachment exports the active turn and future work; it does not import the whole prior conversation. |
| Usage says account limits are unavailable | Check daemon connectivity and whether the account's authentication supports the rate-limit endpoint. Rerun `/diswarm usage` after reconnecting. |
| Session token counts are missing or old | Counters update when Codex emits a usage notification. The card shows the last reported snapshot, including after a restart; it does not infer missing usage from transcript length. |
| A goal button is out of date | Use **Refresh** or `/diswarm goal`. Reconnects, goal replacement, status changes, and budget changes invalidate older controls and open forms. |
| A goal action could not be confirmed | Refresh to read the daemon's current goal before retrying. The bot does not automatically replay an uncertain mutation. |

An inbox reaction means Diswarm recorded the message, not that Codex has started or completed the work. An uncertain-submission warning means the daemon connection failed around submission; check the session before resending.

Ordinary messages received while the daemon is disconnected remain in the local inbox. Reconnects reconcile queued work and recover available history. Deleted or unavailable Discord messages cannot be recovered. Read [recovery and delivery guarantees](architecture.md#recovery-and-delivery-guarantees) before resetting state.

State and transcripts are retained locally; automatic pruning is not implemented. Do not delete the state directory unless you intend to reset mappings and delivery history.
