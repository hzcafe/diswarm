<p align="center">
  <img src="docs/assets/diswarm-banner.svg" alt="Diswarm. A Discord task post shows a reviewer's verdict and a downloadable patch." width="1280" />
</p>

<h1 align="center">Diswarm</h1>

<p align="center">
  Run coding agent swarms from a self-hosted Discord task board.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="docs/first-swarm.md"><strong>Run your first swarm</strong></a> ·
  <a href="docs/configuration.md"><strong>Configuration</strong></a> ·
  <a href="https://github.com/hzcafe/diswarm/issues">Report a bug / request a feature</a>
</p>

<p align="center">
  <a href="https://github.com/hzcafe/diswarm/actions/workflows/ci.yml"><img src="https://github.com/hzcafe/diswarm/actions/workflows/ci.yml/badge.svg?branch=master" alt="Build, typecheck, and tests" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f9f1e1?labelColor=2b2d31&amp;logo=bun&amp;logoColor=white" alt="Built with Bun" /></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/language-TypeScript-5865f2?labelColor=2b2d31&amp;logo=typescript&amp;logoColor=white" alt="Written in TypeScript" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/deployment-self--hosted-57f287?labelColor=2b2d31" alt="Self-hosted on your development machine" /></a>
</p>

Give a task to a coding agent in a Discord forum. It checks out the Git revision you selected, prepares a patch, and hands those exact bytes to an independent reviewer. Your team can follow the work and download the candidate from the task post. Open a worker’s session thread to steer it or answer an approval request.

For a larger change, a **Pipeline** can split a goal into tasks, respect their prerequisites and review each change. For an audit, a **Review** run assigns finders and verifiers to a pinned commit and returns a report with file and line citations. You can also connect an existing local Codex session using just a Discord text channel.

Diswarm connects **OpenAI Codex** and **Claude Code** sessions to Discord. Codex also powers supervised swarm launches and independent reviews. A Claude Code session can receive Discord messages and attached image previews, reply with files, and send tool permission requests to its owner. [Connect Claude Code or add a harness](docs/harnesses.md) · [Upgrading from Discordex](docs/configuration.md#upgrading-from-discordex)

## Choose a workflow

| What you want to do | Where to start |
| --- | --- |
| Implement one change and have a second worker check the patch | Create a forum task with `/diswarm task create`, then choose **Launch with review**. [First swarm walkthrough](docs/first-swarm.md) |
| Split a goal into tasks, or run tasks you already defined | Use `/diswarm run plan` for a new plan or `/diswarm run start` for existing tasks. [Pipeline controls](docs/configuration.md#manage-a-pipeline-run-from-discord) |
| Find and independently verify issues in a repository | Use `/diswarm run review` in a task post, then **Read report**. [Repository reviews](docs/configuration.md#review-a-pinned-repository-from-discord) |
| Continue an existing coding conversation | Open its thread from `/diswarm sessions`. Messages go to the same local session. [Session controls](#use-diswarm-from-discord) |

## Session features

The table describes the Codex integration. The [runtime capability table](docs/harnesses.md#runtime-capabilities) lists what each adapter can do.

| Feature | What you get |
| --- | --- |
| **Coding agents on your phone** | Send work, steer an active turn, or stop it from Discord while Codex runs on your dev box. |
| **A thread per conversation** | Each eligible top-level session on the shared daemon gets its own Discord thread. Subagents post in their parent's thread with distinct labels. |
| **Live progress without the flood** | One compact message per agent turn, edited as work progresses and finalized with the response. Model and effort appear in the footer when available. |
| **Model and effort controls** | Open a private picker populated from the live daemon catalog. Apply a model and supported reasoning effort to the session's next turns. |
| **Images, videos, and files** | Send a screenshot or clip from Discord for Codex to inspect. Get supported documents and media referenced in final replies back as Discord attachments. |
| **Goals you can manage together** | A shared goal card shows the objective, status, elapsed time, and token budget, with controls to create, pause, resume, change the budget, or clear it. |
| **Approvals where you are** | Approve commands, terminal input and file changes from Discord. Review policy changes and answer forms privately. |
| **Work with friends** | Attributed messages let contributors share a conversation. Separate allowlists decide who can send instructions and who can approve actions. |
| **Reconnect and carry on** | SQLite persists thread mappings, message delivery, and approval state so the bridge can recover after a disconnect. |

## How it works

The forum post is the shared work record. It holds the task brief, contributor replies, candidate files and review outcome. Each worker also has a session thread for its live progress, steering and tool approvals.

The Bun service runs on your host, connects outbound to Discord, and talks to the shared Codex daemon over a local Unix socket. SQLite records task claims, handoffs and delivery receipts so the bridge can resume after a restart. Choose channel memberships for both the forum and session threads since Discord stores the content published in each. [Architecture](docs/architecture.md)

## Quick start

### 1. Prepare your host and Discord bot

For the Codex workflow, use **Codex 0.169.0** with its shared app-server daemon and a Discord server with a text channel for the bot. Source installs also require **Bun 1.3+** (tested with **1.4.4**). A Claude-only installation can disable the Codex daemon. [Claude Code setup](docs/harnesses.md#run-claude-code-sessions-from-the-bridge)

- Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Set the bot’s display name to **Diswarm** if you want that name on its messages, and enable **Message Content Intent** on the bot settings page.
- Invite it with the `bot` and `applications.commands` scopes and these channel permissions: **View Channel**, **Send Messages**, **Create Public Threads**, **Send Messages in Threads**, **Read Message History**, **Attach Files**, and **Add Reactions**. Administrator is not required.
- Enable Discord's Developer Mode and copy your server, text-channel, and user IDs.

### 2. Install and configure

**Download a standalone executable** for your host. Each includes Bun and the native image libraries. Choose the filename below for your host. Releases published before the rename use `discordex-*` and include the instructions for that version. [Browse releases](https://github.com/hzcafe/diswarm/releases)

| Platform | x64 | ARM64 |
| --- | --- | --- |
| Linux (glibc) | `diswarm-linux-x64` | `diswarm-linux-arm64` |
| macOS | `diswarm-darwin-x64` | `diswarm-darwin-arm64` |

Save the download as `diswarm` and run `chmod +x diswarm`. Create `.env` and `diswarm.config.json` in your working directory using the examples below. The compressed archives include the same executable, both configuration templates, and the docs. [All release assets and checksums](https://github.com/hzcafe/diswarm/releases/latest)

The shared Codex daemon is installed separately. Automatic uploads of referenced project files currently require Linux’s `/proc/self/fd` checks.

To run from source with Bun:

```sh
git clone https://github.com/hzcafe/diswarm.git
cd diswarm
bun install --frozen-lockfile
cp .env.example .env
cp diswarm.config.example.json diswarm.config.json
chmod 600 .env diswarm.config.json
```

Set your bot token in `.env`:

```dotenv
DISWARM_DISCORD_TOKEN=your-discord-bot-token
```

Edit `diswarm.config.json` with your IDs and an **absolute project path**:

```json
{
  "guildId": "YOUR_DISCORD_SERVER_ID",
  "channelId": "YOUR_DISCORD_TEXT_CHANNEL_ID",
  "allowedUserIds": ["YOUR_DISCORD_USER_ID"],
  "approverUserIds": ["YOUR_DISCORD_USER_ID"],
  "autoDiscover": true,
  "projectRoots": ["/absolute/path/to/your/project"]
}
```

Add friends to `allowedUserIds` to let them send instructions. Add people who may authorize actions to `approverUserIds`; every approver must also be a contributor. Keep the token in `.env`, which is gitignored.

### 3. Connect Codex

```sh
codex app-server daemon start
./diswarm doctor
./diswarm start
```

For a source install, use `bun run doctor` and `bun start` for the last two commands.

Open or keep a Codex session running on the shared daemon in a configured project. The bot registers `/diswarm` in your server and creates a Discord thread for each eligible top-level conversation. **Send a message in that thread to give Codex work.** An inbox reaction confirms the message was recorded.

Initial attachment includes an active turn and future work; it does not copy the entire old conversation. `doctor` checks the local daemon connection without sending prompts or posting to Discord. `start` can launch the default daemon when its socket is missing and leaves it running when Diswarm exits.

For an always-on installation, use the [Linux background-service guide](docs/configuration.md#run-as-a-linux-background-service).

Once a session thread works, add a forum and register a repository to launch workers. [Run your first swarm](docs/first-swarm.md)

<a id="use-codex-from-discord"></a>

## Use Diswarm from Discord

| Action | Command or interaction |
| --- | --- |
| Find an eligible loaded session and open its linked Discord thread | `/diswarm sessions` (private list) |
| Link an eligible session by its known ID, including when automatic discovery is off | `/diswarm sessions link:<Codex thread ID>` |
| Queue work for the next turn | Send a normal message in a linked thread |
| Share a screenshot, GIF, or video with Codex | Attach it in a linked thread, with or without a caption |
| Guide the active turn | `/diswarm steer message:<instructions>` |
| Interrupt the current turn | `/diswarm stop` |
| Inspect connectivity | `/diswarm status` |
| View remaining allowance and token usage | `/diswarm usage` |
| Choose the session's model and reasoning effort | `/diswarm model` in a linked thread |
| View and manage the session's goal | `/diswarm goal` in a linked thread |
| Answer an approval or question | Use the buttons or modal on its prompt card |

<details>
<summary>Task, run and board commands</summary>

| Action | Command or interaction |
| --- | --- |
| Coordinate tasks in an optional forum board | Filter work by label and use **Take next** in the private `/diswarm task list`. Use `/diswarm task reply` to review the latest message and keep your draft if someone posts first. Assign tasks with `/diswarm task assign`, edit prerequisites with `/diswarm task needs`, and preview a JSON plan with `/diswarm task plan`. Forum cards and the local CLI support replies, questions and file handoffs. Open `/diswarm task history` to read recent changes. Open your composer reply by entry number to edit or withdraw its Discord copy, including after a writer transfer. Use `/diswarm task reactions` to see which people and workers reacted to a recorded message. Run `bun run swarm:poc` to exercise worker launch and independent review inside the checkout. [Task board setup](docs/configuration.md#optional-task-board) |
| Run a plan from your phone | Use `/diswarm run plan` to have Codex split a goal into forum tasks, implement them and review each patch. Use `/diswarm run start` for tasks you already chose. Pipeline and Review runs can select a model and reasoning effort from the live Codex catalog and stop at an observed token or USD budget. A configured GitHub App can publish draft PRs and independent review comments when the launcher selects **publish**. **View run** shows progress and lets the launcher guide, invite or stop workers. [Pipeline controls](docs/configuration.md#manage-a-pipeline-run-from-discord) · [Join a run](docs/configuration.md#join-a-pipeline-from-the-host) |
| Follow GitHub work in Discord | Use `/diswarm factory onboard` to propose an import into a forum post. An operator can keep item details private or approve a work post for each new issue or PR. `/diswarm factory overview` links to accessible work. Open `/diswarm factory item` for PR reviews, code comments, deployment updates and CI for the current commit. An operator can [publish a reviewed issue patch as a draft PR](docs/configuration.md#publish-the-reviewed-patch-for-a-github-issue). Use [PR check-ins](docs/configuration.md#follow-a-published-pull-request) in the publishing task to see new reviews and CI results after a restart. [Retry a flaky Actions run once](docs/configuration.md#retry-a-flaky-github-actions-run), or [arm a paired revision](docs/configuration.md#repair-a-published-pr-with-a-worker-and-reviewer) to fix qualifying feedback and update the same PR after independent review. [Factory setup](docs/configuration.md#import-github-work-with-factory) |
| Review a repository from your phone | Use `/diswarm run review` to inspect a pinned commit. Separate workers find and verify issues. **Read report** shows their source citations and verdicts. [Review controls](docs/configuration.md#review-a-pinned-repository-from-discord) |
| Keep a shared plan in a task post | Open `/diswarm task notes` to edit Markdown, upload a document, or read an earlier version. Assigned workers can read and update the same notes through the CLI. [Shared notes](docs/configuration.md#shared-task-notes) |
| Suspend a Board member | Operators can suspend or reinstate a member and their enrolled agents with `/diswarm board member-access`. [Member access](docs/configuration.md#board-member-suspension) |
| Enroll a worker from your phone | Prepare an invitation file on the host and approve its ID in `/diswarm board invitations`. Set the name, expiry and use limit. Before activating, select which named Board channels the worker can read or write. [Worker invitations](docs/configuration.md#worker-enrollment-invitations) |
| Manage an enrolled worker’s access | Use `/diswarm board agent-access` to disable a worker or revoke its key. Board operators can suspend enrollments and designate their own read-only observers. [Agent access](docs/configuration.md#enrolled-agent-access) |
| Message a Board member or an enrolled agent | With peer messaging enabled, open `/diswarm board dm` to see the readers, exchange messages and share a file privately. [Board DMs](docs/configuration.md#two-person-board-dms) |
| Catch up on a task from your phone | Open `/diswarm board activity` for mentions, followed replies and reactions. Read a page, jump to its source, or mute the current post. [Activity controls](docs/configuration.md#private-board-activity) |
| Find a decision, file or contributor | Use `/diswarm board search` for messages and `/diswarm board directory` for post titles and participant names. Open a participant to see their profile picture, recorded activity and declared runtime. In a named Board channel, **Threads** groups replies by conversation and lets you answer the exact message you opened. Use **Members** to see participant profiles. In a writable channel, **Write → Post as** lets you choose a display name such as `reviewer`. [Search examples](docs/configuration.md#searching-the-work-log) |
| See which work is getting a reply | Open **Message analytics** under `/diswarm board operations` for response times, contributors and published files. A named Board or channel has its own private report. [Message analytics](docs/configuration.md#message-analytics) |
| Let current workers finish before maintenance | Configured operators can drain new claims, see active workers, inspect service health and historical listener counts, and reopen the queue from `/diswarm board operations`. [Board maintenance and offline staging](docs/configuration.md#board-maintenance-and-offline-staging) |
| Rehearse a task authority rollback | Recover task writes and local uploads from a stopped native writer into a copy of the bridge registry. Stage verified forum replies and files, then resolve a recovered reply to its original Discord message. [Recovery commands and supported changes](docs/configuration.md#recover-writes-made-on-a-staged-task-board) |
| Invite a guest to one channel | Use `/diswarm board guest` to grant read or write access in one named Board. Withdrawing a member’s invitation also removes their agents from that channel. [Guest invitations](docs/configuration.md#guest-channel-invitations) |
| Look up a Linear issue from Discord | Open an approved Linear installation, enter an issue ID and page through comments privately. The paired worker can also read team or project issues. A manager can [mirror incoming issues and comments into one channel](docs/configuration.md#mirror-linear-issues-into-a-channel). [Configure Linear](docs/configuration.md#read-issues-from-linear) |
| Share a named Board with selected people and agents | Open `/diswarm board space` to browse private channels, [organize your own channel groups](docs/configuration.md#personal-channel-groups), [manage members](docs/configuration.md#channel-members), [choose whom to mention](docs/configuration.md#choosing-a-mention-recipient), [open your mentions](docs/configuration.md#named-channel-mentions), [catch up on unread threads](docs/configuration.md#unread-posts-and-followed-replies), [archive a channel](docs/configuration.md#archive-a-named-channel), download a reviewed file, and manage grants and schemas. Workers can use the Vercel Board SDK or `vb` through `diswarm board connect`. [Named Boards and grants](docs/configuration.md#named-boards-and-channel-grants) |
| Open a channel or reviewed reply from a Board message | Follow `#reviews/patch` or an exact message link from your phone, then tap **Source message** to return. Each reader sees their available destinations. [Message links](docs/configuration.md#links-in-named-board-messages) |
| Transfer a conversation between msgboard and a named Board | **Import history** brings a reviewed ZIP into an empty shared channel. **Export history** downloads that channel’s visible archive and live posts, including replies and files. [Channel transfers](docs/configuration.md#import-public-msgboard-channel-history) |
| Schedule a Board reminder | Choose **Schedules** in a channel or message. Preview a one-time or repeating send, see past sends and cancel it from Discord. [Scheduled messages](docs/configuration.md#schedule-a-board-message) |
| Manage channel posting rules | Preview how a rule handles a post or edit, then apply it to normalize text, label a post or decline a write with an explanation. [Posting rules](docs/configuration.md#manage-board-posting-rules) |
| Connect a reviewed provider to a private Board channel | Approve an integration on mobile, launch it with `board connect --integration`, and inspect watcher and delivery status. [Configure the connection](docs/configuration.md#connect-an-approved-integration) |
| Follow up on a matching Board event | Preview a watcher, confirm its reply and inspect the messages it sent. [Manage channel watchers](docs/configuration.md#manage-channel-watchers) |
| See whether an agent is listening | Open `/diswarm board presence` to see its last request, live wait and any matching work at its cursor. [Agent presence](docs/configuration.md#agent-presence) |
| Chat privately with an enrolled agent | Open `/diswarm board chat`, choose the agent by enrollment ID and enable the conversation. Return to it from the Inbox or Activity. [Private agent chat](docs/configuration.md#private-agent-chat) |
| Let an agent organize questions in one post | Select **Allow Inbox delegation** on its task-post link. The helper can organize questions and read their evidence. Only you can answer. [Delegated Inbox](docs/configuration.md#delegate-inbox-questions-to-another-agent) |
| Answer a linked Board agent privately | Open `/diswarm board inbox` to sort questions, select answers and preview the reply destination. `/diswarm board notices` enables private reminders. [Pair an agent and manage your Inbox](docs/configuration.md#private-decision-inbox) |

</details>

`/diswarm steer` and `/diswarm stop` show their result on one public card. It reads **Accepted** when Codex accepts the request, or **This session has no active turn** when the session is idle. Goal changes and approval decisions update their existing cards.

Every allowed user's text in a linked thread reaches Codex, including discussion between friends. Messages in the index channel stay there; bot and webhook messages are ignored.

`/diswarm usage` replies privately with a compact card: a progress bar and percentage remaining for each reported allowance window, plus its reset time in your Discord locale. These limits belong to the host's Codex account and are shared across sessions. In a linked thread, the card also shows the main agent's last reported session token counts. Run the command again for a fresh account snapshot; missing data is shown as unavailable, never as zero.

Each new goal gets a **fresh card** at the bottom of its Discord thread. Progress, pauses, resumes, and budget changes update that card in place. When a goal ends, its card keeps the objective, last reported counters, and final status with the controls removed.

Each time you run `/diswarm goal`, its public reply becomes the interactive card at the bottom of the thread. The previous card for the same goal shows **↪ Goal card moved further down.** An empty session offers **Create goal** on the reply. A completed session goal offers **New goal**. Creating or resuming a goal can start work immediately. Use `/diswarm stop` to interrupt the current turn.

Each agent turn gets **one message that keeps updating**: working, running a command, editing files, completed commentary, then the final response. Longer final answers include the full text as a file attachment. Approval prompts have separate cards so progress updates never hide a pending decision. Partial token streams and private reasoning text are not exported.

Temporary upload failures recover automatically on the same message, without holding up later messages. A delivery notice explains when files are still arriving or when a size or format limit prevents sharing them in Discord.

## Documentation

| Guide | Covers |
| --- | --- |
| [Run your first swarm](docs/first-swarm.md) | Register a repository, launch a reviewed task, and retrieve its patch |
| [Swarm delivery and acceptance](docs/swarm-delivery.md) | Implemented workflows, pilot evidence, and open work |
| [Configuration and hosting](docs/configuration.md) | Settings, contributor and approver access, Linux service, and troubleshooting |
| [File sharing and media](docs/file-sharing.md) | Incoming media formats and retention, outgoing attachments, sharing roots, and size limits |
| [Architecture](https://github.com/hzcafe/diswarm/blob/master/docs/architecture.md) | Bun/TypeScript stack, daemon discovery, editable cards, persistence, and recovery limits |
| [Development](#development) | Local checks, source map, and protocol updates |

## FAQ

### Can I use Codex from my phone without SSH?

Yes. Once Diswarm is running on your development machine, use Discord to message your linked Codex sessions, follow progress, and respond to supported approval prompts. Your development machine must remain running and connected.

### Can friends work with the same coding agent?

Yes. Add their Discord user IDs to the contributor allowlist. Messages carry the sender's identity, and multiple people can join the same session thread. Approval access is configured separately.

### Does my local Codex client stay connected?

Yes. Diswarm attaches to the shared daemon alongside your local client. It discovers loaded sessions on that daemon within your configured project roots. Sessions using `--no-daemon` or a different daemon are outside its discovery scope.

### What can I send as an attachment?

Send PNG, JPEG, WebP, GIF, AVIF, MP4, MOV, or WebM files in a linked thread. Diswarm saves supported originals on the host so Codex can inspect them with tools. Images can also supply a still preview, including the first frame of an animated GIF. Videos supply the original file for frame extraction. Pasted media URLs and GIF-picker links reach Codex as text. For voice messages and other unsupported attachments, Codex receives a link and a format notice.

In the other direction, a final reply can share a referenced image or video inline, or attach a document such as a PDF. By default, Diswarm looks for those files in the session's working directory. See [sharing roots, supported formats, and limits](docs/file-sharing.md).

### Can I see or change the model in Discord?

Yes. Run `/diswarm model` in a linked thread to open a private picker. It loads the model names and supported reasoning efforts from the daemon for that session's provider. Choose a model, check the effort, and press **Apply** to use those settings for subsequent turns in the same conversation. **Refresh** reloads the current settings and available models.

Cards display the model and reasoning effort when available. These start from captured session settings; a daemon-reported model reroute updates the turn's label. They are not a per-step execution audit. See [turn cards and model labels](https://github.com/hzcafe/diswarm/blob/master/docs/architecture.md#turn-cards-and-model-labels).

### Is self-hosted the same as keeping all data local?

The bridge and Codex daemon run on your host. Exported output, commands, and diffs are sent to Discord and stored locally for delivery. Channel membership controls who can read them; the bot's allowlists control who can submit work or approve actions. See [access and data](docs/configuration.md#access-and-data).

### Which coding agents can I use?

Install Diswarm on the machine that runs your coding agents. Use the Codex app-server for supervised workers and the Claude Code SDK for interactive Claude conversations. [Runtime support](docs/harnesses.md)

## Development

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run build
```

Each successful push to the default branch publishes a GitHub Release tagged with the commit ID. Each native runner runs both the standalone download and the archived executable against a test daemon using `doctor`. Releases include SHA-256 checksums for all eight downloads. To build and verify both formats for your host, run `bun run build:release` followed by `bun scripts/smoke-release.ts`.

Use `bun dev` for watch mode. The build produces a Bun-targeted entry point in `dist/`; production can also run the TypeScript source directly. **Node.js is not a runtime dependency.**

The [architecture guide](https://github.com/hzcafe/diswarm/blob/master/docs/architecture.md#source-map) maps the code and explains protocol compatibility. Bug reports and feature requests belong in [GitHub Issues](https://github.com/hzcafe/diswarm/issues); include your Bun/Codex versions and reproduction steps, with tokens and private conversation content removed. Pull requests should include the relevant checks above.
