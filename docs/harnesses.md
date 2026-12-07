# Coding agent harnesses

A harness runs the coding agent. Diswarm links each participating conversation to a Discord thread and routes messages to the runtime that owns it. A single running bot can serve Codex and Claude Code at the same time.

Use `/diswarm sessions` to find the conversations available to you across registered harnesses. Use `/diswarm status` inside a linked thread to see its supported controls. Existing Codex IDs work as before. The link option also accepts `codex/<native-id>`. Other providers use `<provider>/<native-id>`.

## Runtime capabilities

| Action in Discord | Codex app-server | Claude Code SDK |
| --- | --- | --- |
| Link a conversation | Discover an eligible loaded session or link its native ID | Discover a saved Claude session in an eligible project and link it. The bridge runs it. |
| Send a message and follow the answer | Native turn events update one card with progress and the final answer | SDK messages update one card with tool activity and the final answer |
| Inspect Discord uploads | Existing attachment and media pipeline | Image previews are sent with the message |
| Return a file | Refer to the file in the final response | Refer to the file in the final response |
| Decide a permission request | Native approval types and supported input forms | One-time allow or deny for each tool call Claude asks about, or allow for the session with Claude's suggested rule. Claude's questions get an answer form and its plans a plan review. |
| See the model and usage | Card footers show the model and effort. `/diswarm usage` shows account allowance and session tokens. | Card footers show the model and effort. `/diswarm usage` shows subscription allowance, context use, session tokens and an estimated cost. |
| Select models, steer, stop | Native session controls | `/diswarm model`, `/diswarm steer`, `/diswarm stop`, and `/diswarm mode` for the permission mode. Slash commands and skills typed in the thread run in Claude. |
| Manage goals | Native goal controls | `/diswarm goal` creates and clears goals with Claude's native `/goal`. No token budget or pause. |
| Launch an implementer and independent reviewer from the forum | Managed Codex workers | With `swarm.implementerProvider`, implementers, independent reviewers and planners use Claude Code, with command approvals in Discord. Issue and PR revision work need Codex. With `swarm.reviewProvider`, the read-only workers of a Review run use Claude Code. See [configuration](configuration.md#run-implementers-on-claude-code). |

Board tasks, claims and handoffs are independent of the session transport. Operators can already run another program under a task lease using `diswarm board run TASK_ID -- PROGRAM [ARG ...]`. A managed worker integration also needs native launch and resume, attributable completion, interruption and enforceable reviewer permissions. [Board workflows](configuration.md)

## Run Claude Code sessions from the bridge

The Claude Code SDK harness runs linked Claude sessions inside the bridge with the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). Discord gets the same session controls as Codex. Unlike Channels, no terminal stays open. The bridge host needs Claude Code credentials for the bridge's OS account, for example from `claude` sign-in. Add the owner under `harnesses`:

```json
"harnesses": {
  "claudeSdk": { "ownerUserId": "123456789012345678" }
}
```

The SDK owner must be in `allowedUserIds`. Add the owner to `approverUserIds` to allow Discord approval decisions. A Claude-only installation can set `harnesses.codex.enabled` to `false` when supervised swarms are disabled.

- `/diswarm sessions` lists saved Claude sessions whose project is inside `projectRoots`. Start a session once with `claude` in the project, exit it, and link `claude-sdk/<session-id>`. The bridge resumes it with the SDK when the first Discord message arrives.
- With `autoDiscover` (the default), the bridge also checks every 15 seconds for Claude sessions created after it first ran with discovery on, in a project inside `projectRoots`, and links each one once no Claude process has it open. Exit the terminal `claude` and the thread appears. Sessions saved before that time, archived sessions and swarm worker checkouts are not linked automatically, and at most five sessions are linked per check.
- Diswarm refuses to link or resume a session that another live Claude process has open, using Claude's local process registry. It also refuses a session that is already linked through Channels. Don't reopen a linked session in a terminal while its thread is in use.
- Each SDK result names the messages it answered. When Claude handles several Discord messages in one turn, the last card shows the answer, and the earlier cards say they were answered together.
- To resume interrupted SDK tasks at the usage reset, set `harnesses.claudeSdk.autoContinueAtUsageLimit` to `true` in the bridge configuration and restart Diswarm. It defaults to `false`. When Claude stops a turn at a usage limit and reports a reset within 24 hours, the reply card shows the reset time and a **Cancel** button. **Cancel**, `/diswarm stop`, or a newer message ends the wait. Diswarm can continue the same task up to three times, in the same session with its usual tool approvals. Its goal shows **Usage limited** until Claude starts again.
- Scheduled waits survive bridge restarts. At the reset Diswarm checks the thread for newer messages. If it cannot verify the history, or loses contact after dispatch, the card explains how to continue manually. Billing errors and limits without an eligible reset require a new message.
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

## Integrate a native runtime

Publish a response snapshot with `store.publishResponse(binding, { turnId }, response)`. Use an ordered stream and the same native turn ID for every update to that card. The snapshot supplies display text and a status such as `working` or `complete`. A runtime can also report its model, reasoning effort and error. Diswarm handles Discord message IDs, edits, retries, file sharing and attribution. The SDK harness uses the same publisher with `{ messageId }` for replies to Discord inputs.

Implement `SessionHarness` when a runtime has its own discovery, control or acknowledgment protocol. Codex and the Claude Code SDK both implement this interface. [SessionHarness interface](../src/session-harness.ts) · [Codex implementation](../src/codex-sessions.ts)

| Adapter method | Responsibility |
| --- | --- |
| `list`, `status` | Read available sessions and connection state. Return native session IDs. The registry qualifies them and checks which providers the caller can see. |
| `link` | Validate the native conversation and call `bridge.bindSession(providerId, descriptor)`. The bridge checks the project, creates or recovers the Discord thread and stores its identity. Codex can also supply a parent and the turn at which history starts. |
| `drain` | Deliver saved inputs for the supplied binding and record what the transport actually confirmed. Codex uses queue entries and turn events. The Claude SDK associates replies with the input IDs reported by its session. |
| `approvals` | Check whether a saved request still belongs to the current connection, and submit the exact reviewed decision. Diswarm checks the Discord user, thread and pending request first. |
| `steer`, `stopTurn`, `goals`, `models`, `usage` | Implement the controls the runtime can perform. The same handlers determine which controls appear in thread status and which commands can execute. For `models`, construct `Models` with a `ModelCatalog` that reads, lists and applies the runtime's settings. For `usage`, map the runtime's figures into a `UsageReport` and render it with `usageReportCard`. [Model catalog](../src/models.ts) · [Usage report](../src/usage.ts) |
| `start`, `stop` | Install and release local event listeners. Restore only this provider's work. |

Register the adapter with `bridge.runtimes.register(adapter)` and keep the returned removal function. Use an `owner` for a personal account. An adapter without an owner uses the configured Discord contributor allowlist. Approval decisions also require membership in the approver allowlist. Route inbound runtime events that mutate a session through `bridge.serial` so they stay ordered with Discord input.

Bindings persist the provider and native ID. Older Codex rows retain their Discord threads and are recognized by their existing bare ID. A disconnect or recovery in one provider leaves every other provider's requests with their owner. One failed discovery query can be reported in the bridge log while the other providers still return their sessions.
