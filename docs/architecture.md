# Diswarm architecture

[← Back to the README](../README.md) · [Configuration and hosting](configuration.md)

Diswarm coordinates coding agents through Discord. Session threads carry prompts, progress and approvals. The forum holds shared tasks, worker assignments, patches and review outcomes.

## Coding agent runtimes

| Runtime | Support | Session and worker integration |
| --- | --- | --- |
| OpenAI Codex | Available | Diswarm connects to the local app-server daemon for discovery, turn events, approvals and supervised workers. |
| Claude Code | Opt-in | A stdio MCP channel registers its native session ID and forwards replies and permission prompts over a private Unix socket. |
| Other local harnesses | Extension interface | A configured adapter can register a session, exchange messages, and declare support for image previews and permission decisions. |

The Discord adapter owns the Discord connection. The bridge persists the originating harness and session ID with each thread. The Codex adapter uses the native app-server. Channel adapters register on a local socket and share the Discord inbox, outbox, file sharing and approval UI. The Board process runner can launch an operator-supplied program. The managed swarm supervisor relies on Codex for worker identity, checkout restrictions and review evidence. [Session contracts and capabilities](harnesses.md)

## Tech stack

| Layer | Implementation |
| --- | --- |
| Runtime | Bun; developed and tested with 1.4.4, package minimum 1.3 |
| Language | TypeScript with strict type checking |
| Discord | `discord.js` 14, Gateway events, REST delivery, and Components V2 cards |
| Codex transport | `ws` over the local Unix WebSocket socket; app-server requests and notifications |
| Persistence | `bun:sqlite` with WAL mode |
| Inbound images | `sharp` raster decoding, metadata removal, and static previews |
| Deployment | Host process with an optional systemd user service |
| Validation | Bun tests, TypeScript checks, and Bun build in GitHub Actions |

Standard `node:` compatibility modules and `ws` are used where needed by the transports. Node.js is not a runtime dependency. Diswarm opens an outbound Discord Gateway connection and does not require a public HTTP listener.

## Task board design

The task board follows Vercel Board's model of a thread rooted in a message, an ordered event history, one command interface for people and agents, and task claims with expiring leases. Discord forum posts are external threads. A board task keeps its own ID across Discord deliveries. [Board design](https://github.com/vercel/board/blob/main/SPEC.md) · [Board task semantics](https://vercel.com/docs/board/concepts/tasks)

For **Launch with review**, the supervisor claims the task, prepares an isolated checkout at the registered revision, and binds the implementer to a session thread. At handoff it saves the patch and its SHA-256, releases the implementer’s claim, and reserves the reviewer. The reviewer receives those saved bytes in a fresh checkout. A Pipeline can schedule several such tasks and give dependent workers their prerequisites’ reviewed changes. A repository Review instead runs read-only finders and verifiers and collects their findings in a report. [Worker lifecycle](configuration.md#launch-codex-workers-from-the-forum) · [Delivery evidence](swarm-delivery.md)

| Component | Responsibility |
| --- | --- |
| Board | Validate the actor, command, and current task state. Append accepted facts in order. Read the current task list from those facts. |
| Discord adapter | Verify the guild, configured forum, and contributor. Map an explicit task action to a board command. Render the resulting state in the task thread. |
| Local agent interface | Offer the same task and claim operations to agents under the local operator's authority. A profile distinguishes agents sharing that authority. |
| Delivery | Record the association between a task and its Discord thread, the latest delivered revision, and the card's message ID. Resume unfinished deliveries after restart. |

A task's creator owns it. A worker holds a temporary claim to do the work. An accepted claim records the worker, the lease deadline, and a new claim generation. Renewing or completing checks the current claim. If a worker disappears, another worker can take the task when the lease expires. A completion from an older claim cannot finish the replacement worker's task.

Prerequisites are explicit task IDs. Completing the last prerequisite makes its dependents ready in the same transaction. The holder can yield its claim with a question. The owner unblocks it and the next claim gets a new generation. Discord cards and tags reflect these transitions.

An adopted post records eligible replies after the create/link interaction's snowflake. Task state and the creation cursor survive new entries, edits and tombstones. A worker post commits its evidence, request receipt and forum delivery together. Each post gets its own outbox key. The worker can resume a task-specific wait from the last event sequence. Startup and Gateway reconnect reconcile available messages, and failed reads have a separate recovery cursor or pending message ID. Forum messages never enqueue Codex input. [Operator workflow](configuration.md#optional-task-board)

## Session discovery

Diswarm connects to the configured daemon socket and lists loaded Codex sessions. Automatic discovery periodically checks for eligible sessions within `projectRoots`. An empty list permits all projects. `/diswarm sessions` privately lists eligible loaded sessions with links to their existing Discord threads. With `link:<Codex thread ID>`, the command reads the specified session directly, checks eligibility, and creates or reuses its Discord thread. Linking by ID works independently of the loaded-session list and of automatic discovery.

Scheduled sync requests coalesce while a sync is queued or running, so slow polls do not accumulate duplicate work ahead of incoming instructions. An individual sync still shares the serial queue with those instructions.

Each linked top-level Codex conversation maps to one Discord thread under the configured text channel. Subagents join the parent's thread and retain their own labels. Discovery skips sessions the daemon marks ephemeral because linking requires persistent turn history. The mapping is stored in SQLite so reconnects can reuse the same Discord thread.

If Discord confirms that a linked thread was deleted, Diswarm creates a replacement and moves the parent session and its subagents to it. Deletion events, delivery failures, periodic history checks, and explicit attachment can trigger recovery, including deletions missed while the bridge was offline. Archived, unlocked threads are reopened when needed; permission failures and temporary network errors do not create replacements. Deleting the configured parent channel requires restoring or reconfiguring that channel.

Replacement preserves Codex sessions, goals, queued inputs, pending replies, current turn cards, and live approval controls. It does not stop or restart Codex, and it does not replay previously delivered conversation history. The replacement starter is persisted before rebinding so a restart can reuse it. As with ordinary sends, a crash before recording a successful Discord response is subject to the finite nonce-deduplication window.

The first attachment includes a currently active turn and future activity, without copying the whole old conversation. Tracked sessions are reattached on reconnect and their history is read from the last processed turn. This can keep those conversations loaded in the shared daemon while Diswarm is running.

Reverting Codex history can remove the turns Diswarm uses as its checkpoint. If both saved boundaries are gone, Diswarm picks up active turns, updates existing cards, and recognizes turns containing input from the linked Discord thread. It skips other completed turns because their IDs alone cannot establish whether they happened before or after the Discord thread was linked.

The connection sees only its shared daemon. Sessions running with `--no-daemon` or on another daemon are not discovered.

## Messages and turns

Diswarm reserves an allowed user's message in the SQLite inbox before downloading its attachments. The reservation stores the caption, sender, and attachment descriptors so recovery can finish even after the Discord history cursor advances. The Discord message ID becomes Codex's `clientUserMessageId`, which helps reconcile a submission if the connection fails around acceptance.

Codex receives the ready messages preceding a thread's earliest unfinished reservation. On a temporary attachment failure, later messages can still be saved. Recovery retries for two minutes from the first failure. On the next attempt after expiry it forwards the caption, available files, and names of missing files, then releases the following messages. The inbox update and the final status of the Discord notice commit together. Other sessions and interactive controls can proceed during the download and retry window.

Media preparation reads only the attachment collection on the incoming Discord message and runs outside the bridge queue. A bounded resource pool permits independent channels to prepare media concurrently; ordinary text bypasses the pool. Original files are saved before optional still previews, and durable source references reuse earlier originals across retries. Codex receives usable local paths plus any native image previews. Retention extends through consumption and active tool use. Preview failures and preview-capacity pressure do not discard usable originals. See [inbound media](file-sharing.md#media-sent-from-discord).

Normal messages queue work. `/diswarm steer` adds an attributed instruction to the active turn. Steering and stopping show their outcome on the original public interaction card. It reads **Accepted** once Codex confirms, or gives the reason when the command cannot run. If a steering receipt is lost, the card shows **Unconfirmed**. A matching thread, turn, and interaction ID in Codex history lets the outbox edit that same card to **Accepted**. Recovery skips a deleted reply and never resubmits the instruction to Codex.

Errors from shared goal and approval controls appear in the thread. The source card keeps its controls. Errors from private pickers and access denials are visible to the person who invoked the command.

`/diswarm stop` interrupts the active turn. The index channel is not forwarded; bots and webhooks are ignored.

Codex notifications update durable turn state. The outbox delivers changes through the Discord adapter. A serial work queue coordinates bridge operations, while persisted state lets recovery rebuild deliveries from daemon history.

Final assistant replies carry document/media references parsed from Markdown, before inline truncation. Before delivery, an attachment preparation layer resolves permitted host files and persists immutable snapshots and outcomes in SQLite. Binary snapshots have a bounded cache, with pending deliveries protected from eviction. Discord attachment IDs are retained across message edits, and delivery revision/generation checks prevent an asynchronously prepared older reply from being sent after a newer revision or thread replacement. See [automatic file sharing](file-sharing.md).

## Turn cards and model labels

Each agent turn gets one editable Components V2 message. Progress includes activity such as running a command, editing files, and completed assistant commentary. The same card becomes the final response, including a file with the full text if it is too long for the card.

Updates are coalesced with at least one second between successful edits to a turn card. Retries preserve backoff. Completed assistant text is authoritative; partial token streams and reasoning text are not exported. Interruptions and failures remain visible in the status.

Every agent has its own card, even when subagents share a Discord thread. Approval and input requests use separate cards so progress edits cannot erase a pending decision. Reconnects recover turn state and edit the original message.

Footers show model and reasoning effort when available. The initial values are captured session settings, not per-turn execution telemetry. The source is tracked internally, and a daemon-reported model reroute updates that turn's model label. Later settings changes do not rewrite older cards. Recovered historical turns without a captured model are left unlabeled.

## Model controls

`/diswarm model` reads the linked top-level thread's current settings and paginates `model/list` for its configured provider. A private Components V2 picker offers model and supported-effort dropdowns, with model pages of at most 25 options. The catalog supplies names, descriptions, defaults, and effort choices. Opening or changing the draft does not mutate the session or block the bridge's serial queue.

Pickers are scoped to their contributor, thread, Discord channel, connection epoch, and control revision. Drafts live in a bounded in-memory map for 15 minutes. Apply is serialized with other bridge work, revalidates the live catalog and session settings, and calls `thread/settings/update` with only the thread ID, model, and supported effort. An unchanged selection avoids a write, including when the daemon leaves the current reasoning effort unspecified. The same session and Discord thread remain linked; active and historical turn cards retain their captured settings, while subsequent turns use the new values.

Apply consumes the draft before writing, preventing duplicate clicks from resubmitting. A fresh thread read confirms success. Uncertain writes are never automatically replayed: reopening the command reads the daemon's current settings. Preflight comparisons reject changes observed from another client, but the protocol has no atomic compare-and-set guarantee across clients.

## Usage cards

`/diswarm usage` reads `account/rateLimits/read` on demand and renders an ephemeral Components V2 card. Ten-segment emoji bars visualize the remaining allowance alongside its percentage: blue normally, yellow at 20% or below, and red at 10% or below, with dark empty segments. Window labels come from the reported duration. The card shows up to four metered quota groups. When the daemon supplies no metered groups, it uses the legacy account snapshot. Discord timestamps display reset times relative to the reader. Explicit backend blocking takes precedence over apparently available percentages, and elapsed reset times never imply a refilled allowance.

This read runs outside the bridge's serial work queue so a slow account service cannot delay approvals or turns. Account limits are fetched afresh and are not persisted. Unavailable limits, unsupported methods, and daemon disconnects produce a readable status rather than a guessed allowance.

For eligible linked sessions, `thread/tokenUsage/updated` notifications persist the latest total, input, and output counters with a receipt timestamp in SQLite. A thread's usage card displays its top-level agent's latest snapshot, separately from account allowance; it does not sum subagents. Before the first notification, the card says it is waiting for usage data. Saved counters survive restarts and retain their last-reported timestamp, since the daemon may not replay token usage during reconnection.

## Recovery and delivery guarantees

Codex is authoritative for conversation history and pending requests. Diswarm stores event-derived deliveries before sending them and uses stable keys to ignore repeated events. It uses Discord nonces to reduce duplicate sends around network failures.

Discord's nonce deduplication window is finite. A crash after Discord accepted a message but before its ID was saved can still cause a duplicate after a sufficiently long outage. There is no exactly-once guarantee across the two services.

The outbox records the revision it first attempted for each nonce. If a reply changes after that attempt and Discord returns a message ID on retry, Diswarm saves the ID and edits that message to the current revision. Approval controls become available only after Discord confirms the required review attachment.

Uncertain incoming submissions are reconciled against the daemon queue and history; they are not blindly replayed. Ordinary messages received while disconnected stay in the local inbox. The adapter recovers available missed Discord messages independently per channel. A channel remains gated until its buffered backlog has drained; a slow history read does not buffer unrelated channels. Concurrent catch-up callers share the actual recovery promise. Deleted or unavailable messages cannot be recovered.

Reconnects invalidate old approval controls. Only requests replayed by Codex receive fresh controls; resolution in the local client also removes Discord controls. See [approval behavior](configuration.md#approval-behavior) for decision types, private review and provider verification.

State and transcripts remain on disk. Automatic pruning of conversation records is not implemented; the attachment cache limit does not bound the rest of the database. Deleting the state directory resets mappings and delivery history.

At startup the bridge holds a SQLite write transaction on a separate file in its state directory. Competing starts fail immediately, the main database stays available for queries, and process exit releases the lock. Context validation, legacy ownership checks, and schema migration commit together. The bridge still publishes its PID for older binaries. A PID written by a lock-aware bridge can safely be replaced once the new process acquires the lock. A claim written by an older binary restores the legacy liveness check.

Network and access failures retry with backoff. For known temporary upload failures, the adapter first delivers text with a status notice and reports a partial-delivery receipt. The outbox retains the original desired payload, message ID, and retry schedule, and automatically edits that message when attachments recover. Partial deliveries never hold up later messages in their channel. Backoff increases to at most five minutes; retries survive restart and do not submit approval decisions.

Definitive invalid-payload rejections quarantine the exact failed revision, retaining its payload and error without blocking later output in the thread. A separate notice explains the unavailable content and where it can be reviewed, and `/diswarm status` counts quarantined deliveries. A revised payload or replacement thread restores eligibility. Known size/format failures are not repeatedly uploaded unchanged. Failed warning notices are retained without recursively generating more warnings. Delivery recovery requires no user command.

## State and lifecycle invariants

The bridge has several separate state machines. Their transitions use daemon evidence and persisted delivery records; they do not share a single global status.

| State owner | States and invariants |
| --- | --- |
| Incoming messages | `preparing` reserves the position. A complete or best-effort snapshot becomes `new`, then `submitting`, then `queued` or `unknown`. Matching queue entries recover uncertain acceptance. Matching history marks an input `delivered`, including when another client consumed it. |
| Approval lifecycle | `pending` → `submitted` → `resolved`. A failed write becomes `uncertain` while still on the same connection; only a fresh daemon request replay can restore `pending`. Disconnect expires unresolved prompts, and a fresh connection uses fresh tokens. Terminal prompts never reopen. Write errors/timeouts retire the socket to obtain authoritative replays; decisions are never automatically resent. |
| Approval review details | `loading`, `ready`, or `unsupported`, derived from the request and known item details. Missing commands or diffs disable grants. The private review can still offer a refusal. Later item events, reconciliation, and same-ID replays fill missing details and revise the same prompt without replacing already reviewed action details. |
| Approval review delivery | Persisted `pending`, `ready`, or `unavailable`, independent of the lifecycle. Proposed cards use the shared eligibility rule; the adapter returns the actual review-delivery outcome. Receipts update readiness only for the current revision and channel generation. Clicks and modals require a pending request with ready details and a successfully delivered review. Temporary upload failures retain an automatic delivery retry; size/format rejections explain the specific limitation. |
| Turn cards | `inProgress` becomes `completed`, `interrupted`, or `failed`. Completion and related approval resolution are applied before optional history hydration; hydration failures leave the history checkpoint unchanged for retry. Late activity cannot reopen a terminal turn; late completed assistant items can still repair its final text. |
| Outbox | Pending delivery, retry backoff, partial delivery awaiting attachments, successful delivery, and quarantined rejection are distinct outcomes. A successful send or edit acknowledges only the revision that was sent. Partial receipts preserve the message ID and desired payload while scheduling a retry without blocking the channel. Changes made during delivery stay pending; stale receipts/failures cannot delay or overwrite a newer revision. Further progress updates preserve ordinary transient retry backoff; revised partial deliveries can proceed immediately. |
| Deleted threads and cards | Thread replacement moves all linked agents, approvals, and outbox destinations in one transaction. Delivery generations prevent old in-flight results from acknowledging replacement messages. A deleted bot card is resent on its next failed update, using a fresh, persisted nonce generation. |
| Codex connection | Only the current socket can dispatch events or change connection state. Stop rejects pending requests immediately; callbacks from retired sockets cannot affect a replacement connection. |
| CLI lifecycle | Shutdown prevents startup from continuing after asynchronous preparation or login. It waits for in-flight login before closing Discord, drains accepted work, and attempts every cleanup step even if an earlier step fails. |
| Steering receipts | The pending steering record means acceptance is unknown. A matching RPC receipt or user-message event records acceptance in SQLite. That fact survives the end of the turn and deletion of the Discord response. If Discord is still writing **Unconfirmed**, recovery waits for that edit before writing **Accepted** to the same message. |
| Turn history hydration | A terminal turn can contain completed items alongside drafts seen earlier. Item-completion events and full terminal item lists establish which text can be published. A summary or unloaded view preserves those decisions. During normal history catch-up, the checkpoint stays before a terminal turn until its full item list arrives. |
| Discord input receipts | Live events and history reads share one in-flight operation per message. The SQLite input or warning receipt deduplicates later reads after restart. Discord chooses the inbox or warning reaction from the stored input state. |
| Goals and model pickers | A goal card's delivery key identifies the current goal. Its control version changes when an action's preconditions change. A model picker has an owner, connection epoch, revision, and expiry. Apply claims its revision before writing settings. |
| Original media and outbound files | The inbound cache records the file, its input references, its consuming turn, and its retention time. The outbound cache pins bytes while an upload is pending. A Discord attachment receipt determines whether an edit can reuse an existing upload. |

Empty messages without attachments have durable warning receipt markers. Concurrent live/history receipts share preparation or one warning reply; failures remain retryable. Shutdown drains pending input preparations and warning replies before closing SQLite. Live receipt never advances the history cursor past unseen messages. These markers have the same finite nonce-deduplication and retention limits as other deliveries. Pending input preview snapshots survive restart and uncertain acceptance, and are cleared only after confirmed consumption; input IDs remain durable. Original files have independent retention and consuming-turn pins. Inbox draining queries pending inputs only and makes no queue RPCs for an empty inbox. Shutdown and concurrent flush calls await the actual delivery promise rather than polling flags.

## Shared goal cards

`/diswarm goal` manages the same persisted top-level session goal as the local Codex `/goal` interface. The bot reads `thread/goal/get`, writes `thread/goal/set`, and removes goals with `thread/goal/clear`. Explicit button and modal actions include `origin: "user"`; observing or rendering goal events never changes goal state.

Diswarm publishes a new shared message for each goal it observes. An explicit creation, a goal appearing after an empty state, a change in the daemon’s creation timestamp, or a completed goal becoming active again starts a new card. Progress and budget events update the current card. Completion, replacement, and clearing preserve the previous objective and counters on a read-only card. Every `/diswarm goal` invocation renders the current state and controls in its original public interaction reply. Confirming that reply records its message ID and control version and retires the previous card in one SQLite transaction. Progress updates edit the recorded message. Creating a goal from an empty setup updates that reply in place. Creating from a completed goal uses the modal submission’s public reply and leaves the completed objective in the thread.

Goal notifications trigger an authoritative read, and the regular sync recovers missed updates. SQLite records the current goal’s outbox key together with any final edit to the previous card. Pending deliveries survive restarts. A session linked before this change keeps its existing message for the same goal. When a Discord thread is recreated, the bridge restores only the current goal card.

Controls are scoped to the configured contributor, project, Discord thread, connection epoch, and a version of the goal's objective/status/budget. Progress counters can update without invalidating controls; reconnects and goal edits invalidate old buttons and modals. Every mutation rereads the goal before validating its control version. The protocol has no atomic compare-and-set operation, so these checks cannot make simultaneous writes from separate clients atomic.

Budget edits omit the objective and status to preserve usage accounting. Creating or resuming an active goal lets Codex handle continuation directly; the bridge does not inject an extra prompt or start a duplicate turn. Pausing or clearing does not forcibly interrupt an active turn. An uncertain mutation is never retried automatically: controls are temporarily removed until an authoritative read reconciles the result. Unsupported or unavailable goal reads leave a refreshable status instead of usable stale controls.

## Source map

| File | Responsibility |
| --- | --- |
| [`src/cli.ts`](../src/cli.ts) | Startup, shutdown, daemon bootstrap, and the read-only `doctor` command |
| [`src/runner.ts`](../src/runner.ts) | Startup cancellation and ordered cleanup across service resources |
| [`src/config.ts`](../src/config.ts) | Settings, environment defaults, and validation |
| [`src/codex.ts`](../src/codex.ts) | Unix WebSocket transport, requests, notifications, heartbeat, and reconnects |
| [`src/bridge.ts`](../src/bridge.ts) | Discord session bindings, durable input and output, command dispatch and deleted-thread recovery |
| [`src/session-harness.ts`](../src/session-harness.ts) | Harness registration, session identity, permissions and optional control handlers |
| [`src/codex-sessions.ts`](../src/codex-sessions.ts) | Codex discovery, native turns, approval responses and queue reconciliation |
| [`src/discord.ts`](../src/discord.ts) | Discord Gateway/REST, slash commands, buttons, modals, and message catch-up |
| [`src/board-service.ts`](../src/board-service.ts) | Task commands, the local worker socket, forum cards and evidence delivery |
| [`src/swarm.ts`](../src/swarm.ts) | Worker admission, session binding, deadlines, interruption and paired handoff |
| [`src/swarm-runs.ts`](../src/swarm-runs.ts) | Run state, scheduling and coordination across tasks |
| [`src/discord-runs.ts`](../src/discord-runs.ts) | Pipeline and Review commands and their Discord controls |
| [`src/inbound-media.ts`](../src/inbound-media.ts) | Downloads of explicit Discord attachments and optional still previews |
| [`src/inbound-cache.ts`](../src/inbound-cache.ts) | Immutable original files, retry references, retention and bounded resource slots |
| [`src/turns.ts`](../src/turns.ts) | Durable per-agent turn state and model snapshots |
| [`src/render.ts`](../src/render.ts) | Logical output and prompt rendering |
| [`src/approvals.ts`](../src/approvals.ts) | Supported approval actions shared by rendering and decision validation |
| [`src/components.ts`](../src/components.ts) | Compact Components V2 cards, footers, attachments, and controls |
| [`src/uploads.ts`](../src/uploads.ts) | Shared file-count and byte limits for generated and referenced uploads |
| [`src/references.ts`](../src/references.ts) | Labels for references to attachments included in outgoing messages |
| [`src/usage.ts`](../src/usage.ts) | Remaining-allowance bars, quota windows, and reported session counters |
| [`src/goals.ts`](../src/goals.ts) | Shared goal cards, input validation, control versions, and goal RPCs |
| [`src/models.ts`](../src/models.ts) | Private model/effort pickers, catalog pagination, draft validation, and settings RPCs |
| [`src/store.ts`](../src/store.ts) | SQLite mappings, inbox, outbox, approvals, and turn-card state |
| [`src/types.ts`](../src/types.ts) | The supported subset of the Codex protocol |

## Protocol compatibility and validation

The adapter targets **Codex 0.169.0** and its experimental shared-daemon protocol. Older releases are not assumed compatible. When changing the supported version, generate the protocol definitions in a temporary directory and compare them with `src/types.ts`:

```sh
codex app-server generate-ts --experimental --out <temporary-directory>
```

Live daemon discovery and subscription have been checked locally. Automated tests exercise the protocol over a Unix WebSocket, queue recovery, output recovery, and approvals with simulated peers. A real Discord bot token is required to validate the complete phone → Discord → Codex workflow.

See the [Codex app-server documentation](https://learn.chatgpt.com/docs/app-server) and [Discord Gateway documentation](https://docs.discord.com/developers/events/gateway) for the underlying interfaces.
