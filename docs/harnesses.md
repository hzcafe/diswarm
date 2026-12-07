# Coding agent harnesses

A harness runs the coding agent. Diswarm links each participating conversation to a Discord thread and routes messages to the runtime that owns it. A single running bot can serve Codex and Claude Code at the same time.

Use `/diswarm sessions` to find the conversations available to you across registered harnesses. Use `/diswarm status` inside a linked thread to see its supported controls. Existing Codex IDs work as before. The link option also accepts `codex/<native-id>`. Other providers use `<provider>/<native-id>`.

## Runtime capabilities

| Action in Discord | Codex app-server | Claude Code SDK | Claude Code Channels |
| --- | --- | --- | --- |
| Link a conversation | Discover an eligible loaded session or link its native ID | Discover a saved Claude session in an eligible project and link it. The bridge runs it. | Start Claude with the channel in an eligible project. Discovery creates a thread, or the owner can link the connected session manually. |
| Send a message and follow the answer | Native turn events update one card with progress and the final answer | SDK messages update one card with tool activity and the final answer | The session calls `reply` for progress and the final answer on one card |
| Inspect Discord uploads | Existing attachment and media pipeline | Image previews are sent with the message | The same attachment pipeline, with a tool to fetch each available image preview |
| Return a file | Refer to the file in the final response | Refer to the file in the final response | Refer to the file in the reply tool's text. The same sharing roots and size limits apply. |
| Decide a permission request | Native approval types and supported input forms | One-time allow or deny for each tool call Claude asks about, or allow for the session with Claude's suggested rule. Claude's questions get an answer form and its plans a plan review. | One-time allow or deny on a live channel permission request |
| See the model and usage | Card footers show the model and effort. `/diswarm usage` shows account allowance and session tokens. | Card footers show the model and effort. `/diswarm usage` shows subscription allowance, context use, session tokens and an estimated cost. | With the [Diswarm status line](#report-the-model-and-usage), card footers show the model and effort. `/diswarm usage` shows the 5-hour and weekly allowance, context use and an estimated session cost. |
| Select models, steer, stop | Native session controls | `/diswarm model`, `/diswarm steer`, `/diswarm stop`, and `/diswarm mode` for the permission mode. Slash commands and skills typed in the thread run in Claude. | These operations require a separate Claude interface such as the SDK harness. The channel exposes messages, tools, permission notifications and reported status. |
| Manage goals | Native goal controls | `/diswarm goal` creates and clears goals with Claude's native `/goal`. No token budget or pause. | Not available |
| Launch an implementer and independent reviewer from the forum | Managed Codex workers | With `swarm.implementerProvider`, implementers, independent reviewers and planners use Claude Code, with command approvals in Discord. Issue and PR revision work need Codex. With `swarm.reviewProvider`, the read-only workers of a Review run use Claude Code. See [configuration](configuration.md#run-implementers-on-claude-code). | The managed launcher uses the SDK harness's Claude Code, not a channel session. |

Board tasks, claims and handoffs are independent of the session transport. Operators can already run another program under a task lease using `diswarm board run TASK_ID -- PROGRAM [ARG ...]`. A managed worker integration also needs native launch and resume, attributable completion, interruption and enforceable reviewer permissions. [Board workflows](configuration.md)

## Connect Claude Code

1. On the bridge host, add the following member to `diswarm.config.json`. Replace the sample snowflake with the owner's existing ID from `allowedUserIds`. Include this user in `approverUserIds` to enable Discord decisions. Apply the config when starting or restarting the bridge.

   ```json
   "harnesses": {
     "claude": { "ownerUserId": "123456789012345678" }
   }
   ```

   A Claude-only installation can also set `"codex": { "enabled": false }` inside `harnesses`. Leave Codex enabled if the installation runs supervised swarms. `diswarm doctor` reports the configured socket paths. The Claude socket is `harnesses/claude.sock` under the bridge's effective `stateDir`.

2. Start an authenticated Claude Code CLI in the project directory under the same OS account as the bridge. Use its canonical project path when setting `projectRoots`. For **local channel development**, supply the MCP configuration only to the session you want to link. Substitute absolute paths for the executable and socket.

   ```sh
   claude --mcp-config '{"mcpServers":{"diswarm":{"command":"/absolute/path/to/diswarm","args":["harness","claude-channel","/absolute/state/harnesses/claude.sock"]}}}' \
     --dangerously-load-development-channels server:diswarm
   ```

   For a source checkout, use the absolute Bun executable as `command`. The corresponding `args` are `["/absolute/checkout/src/cli.ts","harness","claude-channel","/absolute/state/harnesses/claude.sock"]`. Claude handles sign-in, project trust and the local development-channel confirmation. Leave this CLI session running. The bridge and adapter do not need Claude credentials.

   For an **organization-approved plugin**, the repository and release archive contain a Claude plugin marketplace. Put the Diswarm executable on the Claude process's `PATH`. Register the local checkout or extracted archive with `claude plugin marketplace add /absolute/path/to/diswarm-directory`, then install `claude plugin install diswarm@diswarm`. The organization must enable channels and allow the `diswarm` plugin from the `diswarm` marketplace. Launch the selected session with:

   ```sh
   DISWARM_CLAUDE_SOCKET=/absolute/state/harnesses/claude.sock claude --channels plugin:diswarm@diswarm
   ```

   Channels are an Anthropic research preview. During the preview, the regular flag checks the effective allowlist. A successful MCP handshake can occur even when the client declines channel events. [Channels and organization settings](https://code.claude.com/docs/en/channels)

3. Open `/diswarm sessions` in Discord. With `autoDiscover` enabled, open the linked thread. Otherwise use the command's `link` option with the displayed `claude/<session-id>`. Send a short message. A reply in that thread verifies both directions. Only the configured Discord owner can send instructions into that harness or decide its prompts. Thread visibility follows Discord channel permissions.

Resuming the same native Claude session ID in the same project reconnects its existing thread. Claude passes the session ID to the MCP subprocess at launch. If you use `/clear` to create a new conversation, restart the channel process with the new session before sending Discord input to it. [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)

## Run Claude Code sessions from the bridge

The Claude Code SDK harness runs linked Claude sessions inside the bridge with the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). Discord gets the same session controls as Codex. Unlike Channels, no terminal stays open. The bridge host needs Claude Code credentials for the bridge's OS account, for example from `claude` sign-in. Add the owner under `harnesses`:

```json
"harnesses": {
  "claudeSdk": { "ownerUserId": "123456789012345678" }
}
```

- `/diswarm sessions` lists saved Claude sessions whose project is inside `projectRoots`. Start a session once with `claude` in the project, exit it, and link `claude-sdk/<session-id>`. The bridge resumes it with the SDK when the first Discord message arrives.
- With `autoDiscover` (the default), the bridge also checks every 15 seconds for Claude sessions created after it first ran with discovery on, in a project inside `projectRoots`, and links each one once no Claude process has it open. Exit the terminal `claude` and the thread appears. Sessions saved before that time, archived sessions and swarm worker checkouts are not linked automatically, and at most five sessions are linked per check.
- Diswarm refuses to link or resume a session that another live Claude process has open, using Claude's local process registry. It also refuses a session that is already linked through Channels. Don't reopen a linked session in a terminal while its thread is in use.
- Each SDK result names the messages it answered. When Claude handles several Discord messages in one turn, the last card shows the answer, and the earlier cards say they were answered together.
- The session runs with Claude Code's own system prompt (the SDK's `claude_code` preset) and loads the user, project and local Claude settings, so `CLAUDE.md`, skills, hooks, plugins, MCP servers and allow and deny rules apply as in the terminal.
- Tool calls that Claude's permission settings would prompt for open Discord **Approve once** and **Decline** cards. When Claude suggests a rule that would stop it asking again, the card also offers **Approve for this session** and names the rule. Diswarm applies that rule to the running session only, never to a settings file, even when Claude suggests one.
- Claude's multiple-choice questions (`AskUserQuestion`) open a **Your input is needed** card with an **Answer** form. Type an option's number or label, several comma-separated when the question allows more than one, or your own answer. **Review privately** also offers **Skip these questions**.
- When Claude presents a plan in plan mode (`ExitPlanMode`), a **Plan ready for review** card shows the plan with **Approve plan**, **Approve and auto-accept edits** and **Keep planning**. Auto-accept switches the session to `acceptEdits`, as the terminal's matching choice does.
- `permissionMode` sets the starting mode: `default` (the default), `acceptEdits`, `plan` or `dontAsk`. An approver can change it for a running session with `/diswarm mode`. The latest mode, including one Claude switched to after an approved plan, carries over when the Claude process restarts, but not across a bridge restart. `bypassPermissions`, where every tool runs without asking, is available as a starting mode and in `/diswarm mode` only with `"allowBypassPermissions": true`. Claude Code refuses bypass mode when it runs as root, so a bridge running as root cannot use it.
- A message that starts with a slash command Claude lists, such as `/compact`, `/goal …` or a skill like `/code-review`, reaches Claude as that command, without the Discord sender line that would stop it from running. Other text that starts with `/` stays an ordinary message. Output from a local command such as `/compact` appears on its card.
- `/diswarm goal` sets a goal with Claude Code's native [`/goal`](https://code.claude.com/docs/en/goal): after each turn Claude checks the condition and keeps working until it holds. The card offers **Create goal**, **Clear** and **Refresh**; Claude goals have no token budget or pause. The goal's work appears on its own response card. The card shows **Complete** once Claude's check lets the session stop, which means the condition was met or judged unreachable (the last reply says which), and **Blocked** if Claude ended the turn after its goal check kept it going too many times in a row. A `/goal` typed in the thread updates the card too. The goal is stored in the Claude session, so it survives restarts.
- `/diswarm model` lists the models and effort levels the SDK reports. The choice applies to later turns and is restored when the session restarts. `/diswarm stop` interrupts the turn, and its card shows **Interrupted**.
- `/diswarm steer` sends an urgent message. Claude ends the current turn at the next tool boundary and answers the steer as a new turn, and that answer replaces the steered message's card. A tool that is already running, such as a long command, finishes first. A steer also declines any open permission request, because Claude reads the steer only after that request is answered.
- `/diswarm usage` shows the 5-hour and weekly allowance windows Claude reports with each response, the session's context use and token totals, and Claude Code's estimated cost.
- If the Claude process exits, its pending permission requests are declined. Answered cards show the failure. Messages it hadn't acknowledged are marked uncertain rather than replayed. The next Discord message starts the session again.
- In a source checkout, the SDK uses its bundled Claude Code CLI. A compiled release uses `claude` from `PATH`. To choose a binary, set `"executable": "/absolute/path/to/claude"`.

## Report the model and usage

Claude Code passes the current model, effort level, context use, estimated cost and subscription rate limits to its [status line command](https://code.claude.com/docs/en/statusline). Use the Diswarm helper as that command for the linked session. It saves a private snapshot next to the harness socket, and the channel adapter forwards each new snapshot to the bridge.

```sh
claude --settings '{"statusLine":{"type":"command","command":"/absolute/path/to/diswarm harness claude-statusline /absolute/state/harnesses/claude.sock"}}' \
  --mcp-config '…' --dangerously-load-development-channels server:diswarm
```

With the plugin, `DISWARM_CLAUDE_SOCKET` also supplies the socket, so the command can be `diswarm harness claude-statusline`. By default the helper prints a compact line such as `Opus · high · ctx 8% · 5h 24%`. To keep an existing status line, append `-- COMMAND [ARG ...]`. The helper passes the same input to that command and prints its output. If Diswarm can't save the snapshot, the status line still renders.

- Response cards record the model and effort that were current when each card was written. Older cards are never rewritten.
- Claude Code updates the status line after each assistant message. The first snapshot arrives after the session's first update, and the allowance appears only after the first API response. Claude Code reports rate limits only for Claude subscription plans. Before then, `/diswarm usage` says that nothing has been reported yet.
- In a session thread, `/diswarm usage` shows that session's report. In the parent channel, it shows the newest report from any connected session, without per-session figures. When several harnesses report usage, the parent channel shows each one in a single card.
- Context use is reported by Claude Code. The cost is Claude Code's client-side estimate at list price, not a bill. Diswarm doesn't present the per-request token counts as session totals.
- This is display only. Changing the model, steering or stopping a turn still requires a separate Claude interface.

## Delivery and recovery

- Each response has one Discord card. Codex associates the card with a native turn. Claude and other channel adapters use the originating Discord message ID. Call `reply` with `phase: "progress"` for updates and `phase: "final"` for the full answer. Each call replaces the card text. Replaying an earlier update leaves the latest answer visible, including after a reconnect.
- Diswarm saves input before offering it to an adapter. The first reply confirms receipt and saves the card update in one transaction. Older adapters may omit `phase`. They can update the same card with a subsequent answer. Cards created before the upgrade can receive those updates too.
- Inputs saved while the session is offline can be sent when it reconnects. If the connection closes after an offer and before a reply, Discord shows the uncertainty. Replaying such a message automatically could run the user's instruction twice. A later reply from the resumed session can confirm it.
- A live channel permission request offers **Approve once** and **Decline** on its Discord card and on each private review page. The choice applies to the entire tool call, including input the harness omitted from its preview. Diswarm checks the approver, session, thread and connection before relaying one decision. Claude can also resolve the prompt in the terminal and supplies no resolution acknowledgment to the channel. An old Discord card cannot authorize a request on a new connection.
- Discord forwards explicit message attachments through the existing media pipeline. Image previews stay available through progress updates and are released by a final or unphased reply. Completed answers can attach referenced files. [File handling](file-sharing.md)

## Add a local adapter

An external adapter can implement protocol version 1 and be enabled entirely through configuration. For example, add this entry under `harnesses.extensions` and run the adapter under the bridge's OS account:

```json
[
  {
    "id": "example",
    "name": "Example agent",
    "ownerUserId": "123456789012345678",
    "images": true,
    "permissions": false,
    "usage": true
  }
]
```

The bridge listens on `<stateDir>/harnesses/example.sock`. It accepts WebSocket text frames over this Unix socket. The socket directory is private to the OS user, and the socket is mode `0600`. Processes running as that OS user are trusted adapters. The bridge chooses the provider and Discord owner from the listener configuration. An adapter supplies a stable native conversation ID and its absolute working directory.

| Direction | Frame | Result |
| --- | --- | --- |
| Adapter → bridge | `{"id":1,"method":"connect","version":1,"sessionId":"native-42","cwd":"/work/project"}` | Returns the tool catalog. A second live connection for the same provider and native ID is rejected. |
| Bridge → adapter | `{"event":"message","id":"123","content":"…","images":1}` | Deliver the text to the native session. The string ID identifies the original Discord input. |
| Adapter → bridge | `{"id":2,"method":"tool","name":"read_image","args":{"message_id":"123","index":0}}` | Returns MCP-style image content when image support is enabled. |
| Adapter → bridge | `{"id":3,"method":"tool","name":"reply","args":{"message_id":"123","phase":"final","text":"Done."}}` | Updates the response card in the originating Discord thread with the finished answer. |
| Adapter → bridge | `{"id":4,"method":"permission","args":{"requestId":"r1","tool":"Read","description":"Read the report","preview":"report.md"}}` | Opens a Discord review if this provider declares permission support. |
| Bridge → adapter | `{"event":"decision","requestId":"r1","behavior":"allow"}` | Deliver this verdict to the native pending request. The other behavior is `deny`. |
| Adapter → bridge | `{"id":5,"method":"status","args":{"model":{"id":"model-1","name":"Model"},"effort":"high","context":{"usedPercent":8,"windowTokens":200000},"costUsd":0.01,"limits":[{"id":"five_hour","usedPercent":23.5,"windowMins":300,"resetsAt":1800003600}],"reportedAt":1800000000}` | Records the session's model and effort for later response cards. Every field except `reportedAt` (epoch seconds) is optional, and an older report never replaces a newer one. With `"usage": true`, `/diswarm usage` renders the latest report. |

Use a positive integer request ID and match it to a response containing `id` and either `result` or `error`. Events have an `event` discriminator. After a disconnect, establish a new connection and register again. Adapter registration and tool calls run through the same ordered bridge operations as Discord input. The adapter never chooses a Discord destination for replies or images.

For extensions built into the bridge, add a `harnessTool` to a `HarnessDefinition`. A single Zod schema validates arguments and supplies the advertised JSON schema. Tools receive a session-scoped context for replies and image reads. The Claude adapter maps this catalog to MCP tool discovery. The integration tests exercise a second provider with an additional tool. [Tool contract](../src/harness-tools.ts) · [Integration tests](../test/harness.test.ts) · [Anthropic channel protocol](https://code.claude.com/docs/en/channels-reference)

## Integrate a native runtime

Publish a response snapshot with `store.publishResponse(binding, { turnId }, response)`. Use an ordered stream and the same native turn ID for every update to that card. The snapshot supplies display text and a status such as `working` or `complete`. A runtime can also report its model, reasoning effort and error. Diswarm handles Discord message IDs, edits, retries, file sharing and attribution. Channel adapters use the same publisher with `{ messageId }` and get durable input acknowledgment and replay protection.

Implement `SessionHarness` when a runtime has its own discovery, control or acknowledgment protocol. Codex implements this interface directly. The local channel adapter implements it once for Claude Code and the other providers configured under `harnesses.extensions`. [SessionHarness interface](../src/session-harness.ts) · [Codex implementation](../src/codex-sessions.ts)

| Adapter method | Responsibility |
| --- | --- |
| `list`, `status` | Read available sessions and connection state. Return native session IDs. The registry qualifies them and checks which providers the caller can see. |
| `link` | Validate the native conversation and call `bridge.bindSession(providerId, descriptor)`. The bridge checks the project, creates or recovers the Discord thread and stores its identity. Codex can also supply a parent and the turn at which history starts. |
| `drain` | Deliver saved inputs for the supplied binding and record what the transport actually confirmed. Codex uses queue entries and turn events. Claude confirms receipt through a reply tool call. |
| `approvals` | Check whether a saved request still belongs to the current connection, and submit the exact reviewed decision. Diswarm checks the Discord user, thread and pending request first. |
| `steer`, `stopTurn`, `goals`, `models`, `usage` | Implement the controls the runtime can perform. The same handlers determine which controls appear in thread status and which commands can execute. For `models`, construct `Models` with a `ModelCatalog` that reads, lists and applies the runtime's settings. For `usage`, map the runtime's figures into a `UsageReport` and render it with `usageReportCard`. [Model catalog](../src/models.ts) · [Usage report](../src/usage.ts) |
| `start`, `stop` | Install and release local event listeners. Restore only this provider's work. Async transport setup and teardown can use the service runner, as the Unix listener does. |

Register the adapter with `bridge.runtimes.register(adapter)` and keep the returned removal function. Use an `owner` for a personal account. An adapter without an owner uses the configured Discord contributor allowlist. Approval decisions also require membership in the approver allowlist. Route inbound runtime events that mutate a session through `bridge.serial` so they stay ordered with Discord input.

Bindings persist the provider and native ID. Older Codex rows retain their Discord threads and are recognized by their existing bare ID. A disconnect or recovery in one provider leaves every other provider's requests with their owner. One failed discovery query can be reported in the bridge log while the other providers still return their sessions.
