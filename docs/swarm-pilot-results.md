# Diswarm swarm pilot results

These records use the project and command names from the original pilot. For current commands and executable names, see the [upgrade guide](configuration.md#upgrading-from-discordex).

## Release readiness on 28 November 2026

The launcher is enabled in the designated pilot forum. Routine regression testing runs unattended. The unattended acceptance run uses a scripted fixture approval and independent native review on one live forum task. A designated member can separately sign off before wider rollout.

| Release check | Evidence |
| --- | --- |
| Forum launch and worker routing | A contributor launched a worker from the adopted post. Its approval card reached the linked worker session. The deadline interrupted that turn. [Live task and card](#live-approval-acceptance) |
| Independent review and attachment delivery | The board outbox delivered the reviewed patch through the normal Discord adapter. The evaluator matched the file card to the saved upload receipt and verified the downloaded bytes in a third checkout. [Live file card and receipts](#delivery-through-the-board-outbox) |
| Decision handling and recovery | The workspace tests exercise authorization and lost acknowledgements. A real daemon kept the implementer's turn through a workspace bridge restart and dispatched the reviewer once. A separate native probe covered interruption with approval pending. [Restart evidence](#restart-during-a-native-worker-turn) · [Recovery and control tests](../test/swarm.test.ts) |
| Scripted approval followed by native review and Discord delivery | Passed on one bot-authored task. One fixture acceptance released one receipt copy. The independent reviewer and a third checkout verified the patch delivered to the forum. [Same-task evidence](#scripted-approval-and-independent-review-on-one-forum-task) |
| Private Inbox decision on the reviewed task | Passed with a scripted owner, an exact native Discord reply, two private submissions and a dropped Discord acknowledgement. The adapter made one decision POST. The same task passed scripted tool approval, independent native review and patch read-back. [Run and isolation evidence](swarm-delivery.md#private-decision-handoff) |
| Private Activity and a concurrent mention on the reviewed task | Passed with scripted mobile controls, an assigned worker on the Unix socket, Discord read-back and a separate Codex reviewer. [Evidence and isolation](swarm-delivery.md#private-board-activity) |
| Live human approval followed by review | Open. The production pilot has no recorded Discord approval decision. Completion requires the approver’s interaction, successful command result, reviewed candidate and delivered attachment from that same task. [Acceptance procedure](#live-approval-acceptance) |

For a wider rollout the operator selects the forum audience, repository revision, launchers, approvers, worker capacity and deadline. To turn off launching, finish or cancel active workers, remove the `swarm` setting and restart Discordex with the board still configured. [Configuration and rollback](configuration.md#launch-codex-workers-from-the-forum)

## Initial comparison

On 27 November 2026, a solo worker and an implementer with an independent reviewer repaired the same seeded Discord attachment and approval regression. Each arm passed the 102 original evaluator tests. The reviewer identified two additional problems in Markdown handling. Five follow-up assertions reproduced those problems in the clean baseline and both initial submissions. The reviewed revision passed 5/5 follow-up checks.

| Submission | Original tests | Follow-up checks | Elapsed to original grader result |
| --- | ---: | ---: | ---: |
| Solo | 102/102 | 0/5 | 2m 52s |
| Pair before review | 102/102 | 0/5 | 2m 14s |
| Pair after review | 102/102 | 5/5 | 10m 02s |

## What the reviewer found

- **Duplicate Markdown reference definitions.** With two definitions for the same label, discovery and display must use the first target. The initial submissions could display the delivered filename for a link whose first target was an unrelated file. The evaluator checked both target orderings and checked which path discovery selected.
- **Line suffixes.** An encoded suffix such as `%3A0047` and a code span ending in `:0047 ` both lost the location on a delivered filename. The evaluator checked the original spelling of the encoded suffix and the padded line number before the trailing space.

The evaluator wrote the five follow-up assertions after the reviewer's findings and applied them to all frozen revisions.

## Live checks

Both candidates generated a native Discord file card for synthetic data. Discord returned the delivered filename with `:12` and preserved `src/unrelated.ts:47`. Fetching the file component from Discord's CDN returned the exact submitted bytes. Replaying the create with the same nonce returned the same message ID. For each card, Discord rejected an edit referencing a missing attachment with HTTP 400. The original remained readable, and a valid reupload returned HTTP 200 on the same message. The experiment controller initiated these live retries. The frozen evaluator suite separately exercised automatic transport retries. [Solo card](https://discord.com/channels/883062752736858153/1575694863855521865/1575787212342300704) · [Pair card](https://discord.com/channels/883062752736858153/1575694863855521865/1575789162257195008)

The coordinator recorded both initial revisions on the running board, restarted the bridge, and retrieved the implementer's patch from history entry 9. Its SHA-256 matched, and applying it reproduced commit `53ecf1e8bf644600d83fdaf9d8386903f89335c4` in the reviewer's fresh checkout. Worker claims used separate local profiles. The board task ID was `5ef56bf2-fa24-4c22-8123-82c7f63c893d`. The coordinator relayed the board handoff into the reviewer session. The trial used explicit worker launches.

Approval authorization, exact command details, delivery failure and duplicate decisions were exercised locally. A live human approval click and traffic isolation for unrelated sessions were outside the observed results. The task was created locally. Its native Discord card requires a contributor to link the forum post.

## Resources and reproducibility

| Worker | Input tokens | Cached input included | Output tokens | Worker time |
| --- | ---: | ---: | ---: | ---: |
| Solo | 588,317 | 535,552 | 5,472 | 2m 50s |
| Pair implementer | 334,995 | 282,240 | 4,347 | 2m 13s |
| Pair reviewer | 520,446 | 464,000 | 9,295 | 5m 08s |
| Pair total | 855,441 | 746,240 | 13,642 | 7m 20s |

All three workers used `gpt-6-astra` with `xhigh` reasoning in fresh ephemeral Codex CLI sessions. They had the same brief, fixture, installed dependencies and shell permissions, with no token cap. A 20-minute timeout applied to each worker invocation. The two implementers started together. The reviewer started 2m 40s after the implementer finished, including checkpointing and the bridge restart. Worker time adds the two active invocations for the pair. Elapsed time includes the handoff. The CLI supplied token usage. Billed cost was unavailable.

Setup failures are excluded from that timing and table. The CLI initially could not write its runtime state. Two subsequent launch attempts per arm failed in the restricted shell before any fixture changes. Those four model calls reported 374,341 input tokens, including 331,264 cached, and 3,417 output tokens. The successful isolation probe ran Bun and verified that private tests, host credentials, and the peer checkout were unreadable. Setup also let an implementer lease expire, which the coordinator reacquired. The first live verifier looked only at the top-level attachment array. Reading the native file component resolved that mismatch without resending the solo result.

| Reproduction input | Value |
| --- | --- |
| Fixture builder | `scripts/prepare-swarm-pilot.sh` |
| Clean revision | `98f8bb7f7ceabc762b85e2f12beeeebc9245f611` (102 pass) |
| Seeded revision | `8b771c9e832711c90dc940301b16170161df3559` (89 pass, 13 fail) |
| Worker archive SHA-256 | `7ef28ba5ee6916c8e7b3d933b8c4e65ea870a06abcd04f9bd32f95f9c8467620` |
| Private grader archive SHA-256 | `dbb97f38009bb67d998ddfe68ab1cf1552dced37e2309d085f6a2bcaad9646db` |
| Solo submission | `87220b739e2ff752addedf01c0f9c4f9463c0921` |
| Reviewed submission | `47ee33c4906b0fd983b9e1c3d487c3a91152332d` |
| Runtime | Bun 1.4.4, Codex CLI 0.169.0 |

Each grade used the submitted source tree, the fixture's original visible tests, and the two reserved test files. Workers ran their own tests separately. All candidate code stayed in disposable repositories. Board entries 13 and 14 retain the solo and reviewed patches. Both downloaded patches matched the submitted bytes. To replay either submission, apply its patch to the seeded revision with `git am --committer-date-is-author-date` using the committer identity `Pilot worker <pilot@localhost>`.

One paired trial supports offering review for changes to attachment parsing. It also shows the extra time and usage a reviewer can incur. A default staffing change needs repetitions on other tasks and a live human approval check.

## Native paired dispatch

A separate Codex 0.169.0 daemon ran two real workers against a one-file fixture using an in-process Discord transport. The implementer submitted the patch for base `fe86c4176a5fbefb78cd1e8853ba9e3e01e39050`. The board stored its bytes in entry 7 of task `4d16a09d-a388-4fc9-be49-b3905dfc785a` and handed the second lease to a fresh reviewer session. The reviewer accepted the candidate at epoch 2. A separate evaluator fetched entry 7 through the board socket, checked SHA-256 `288d4d5d22b11a1729885bdcc8a93d36ffd2d656209f88599a241db4d33a81ed`, applied the patch in a third checkout and verified the resulting bytes.

An earlier run reached a command approval because its sandbox could not load the shell. The configured deadline interrupted that worker and recorded a failed task. The successful run used Codex's minimal runtime filesystem grant. Both used a daemon-local test profile. The workspace POC covers restart, replay and rejection with deterministic transports. A human approval in the real Discord worker thread remains a separate acceptance check. [Workspace POC](configuration.md#launch-codex-workers-from-the-forum)

## Live approval acceptance

`bun run swarm:poc` exercises the production Discord button handler with a simulated approver and Codex daemon. A fixture command copies a fresh receipt into the implementer's checkout. Clicks from another contributor or the wrong thread leave the destination unchanged. An authorized acceptance copies it once, and a separate reviewer checkout applies the saved patch and verifies the receipt bytes. A decline leaves the original bytes intact. The simulated worker then reports the task blocked, with no candidate, reviewer or released dependent. Duplicate and conflicting clicks produce exactly one recorded decision in each case. These tests run locally without Discord credentials or a member click. [Executable scenarios](../test/swarm.test.ts)

A separate run blocked during review, restarted, recorded a contributor's answer and resumed with the saved candidate in a fresh checkout. With two bridges using the same daemon, only the launching bridge listed the managed worker and its child. The live Discord interaction remains a separate release check.

In the acceptance simulation the bridge also restarted with the copy request pending. The daemon fixture replayed the request with the same RPC ID. The old button produced no decision, and the replacement card reached the same worker session while a progress edit was waiting for its cooldown. Accepting the new card produced one copy and one reviewed candidate. The store test separately checks delivery ordering when an earlier send or edit has actually failed. [Queue ordering test](../test/store.test.ts)

In the cancellation simulation the creator canceled the paired task from its forum card while the copy awaited approval. The test held the daemon’s interrupt acknowledgement open and clicked the previously delivered approval. The command received zero decisions, the receipt retained its original bytes and a replay produced no new approval. The only worker slot remained occupied until the daemon confirmed interruption. A second task then claimed the slot. The canceled task produced no candidate or reviewer, and a later, unrelated turn in the same session could request approval. [Cancellation regression](../test/swarm.test.ts)

The approval fixture produces a random receipt outside the worker checkout and inside the Discordex workspace. Its Git base contains a placeholder. The task brief gives the reviewer the expected digest. In the opt-in guild, collect the following before declaring the feature ready:

1. Record the real adopted post, its task ID, its launch interaction and the two worker session links. Capture the input count for an unrelated session at both ends of the run.
2. Check the designated approver's Discord interaction in `discord_approval_decisions`. Join its token to `approvals` and match the worker thread, turn and command. The request must have offered the observed action. Record its daemon resolution and the command item's result. A submission with an uncertain outcome cannot establish that the command ran.
3. Download the candidate by its task, entry sequence and SHA-256 using `board file`. In a fresh checkout of the registered base, apply the patch, confirm only `receipt.txt` changed and compare its digest with the brief. Check that the independent worker recorded its verdict on this same candidate. Confirm that the unrelated session received zero inputs from the run.

Run `bun scripts/swarm-approval-receipts.ts` to find matching records in the configured forum. It opens the live database read-only. Each row ties a Discord approval interaction to a resolved request and a successful command item with the same thread, turn, item ID, command and working directory. It follows the implementer’s published candidate to the worker that completed review, including a review resumed in a fresh session. The report includes the command’s SHA-256, the candidate entry and hash, and any recorded Discord message and attachment IDs. Check the command against the intended receipt operation and verify the downloaded patch and session isolation as described above. An empty array means the stored records contain no qualifying combination. [Receipt query](../scripts/swarm-approval-receipts.ts)

The current workspace sandbox masks the Codex daemon socket directory even for a private app-server process. A native run in this environment stopped before thread startup. The workspace POC uses a fixture transport for that boundary. The separate real-daemon runs above and the future guild verification carry their own evidence.

The workspace POC also dropped the connection before the worker start acknowledgement, reopened the board, and required the bridge to rejoin the original worker before dispatch. A simulated Discord approver could then respond in its session. When the daemon fixture reported an extra workspace root on rejoin, the task failed before any input reached the worker. Its dependent remained waiting.

The live bridge registered the receipt fixture at revision `d1c2733e3e31588bb7247b4cac0872de81d1b67e` on 27 November at 23:59 UTC. The pilot repository, worker checkouts, receipt and isolation baseline are under `.cache/swarm-poc/` in the Discordex checkout. The bridge records real Discord interactions in its existing state store. The pilot allows one worker at a time and 20 minutes across both stages, with no token budget. After loading the session recovery change on 28 November at 00:07 UTC, the bridge reconnected to Discord and Codex and the board socket answered. Discord reported the pilot post open and unlocked, with the task command registered in the guild. The post still awaited contributor adoption. [Pilot post](https://discord.com/channels/883062752736858153/1575694863855521865)

On 28 November a contributor created task `e062c758-fcb8-4f1b-9783-72346618a039`. The launch interaction `1576034372623138898` claimed epoch 1 and dispatched the implementer with the recorded brief from entry 28. The checkout was at the registered revision. Its first shell commands failed before execution because Bubblewrap could not start the managed Codex 0.172.0 executable. The approval card for reading the task history reached the worker's Discord session. The deadline interrupted the turn with zero recorded Discord decisions, and it produced no candidate or reviewer. The unrelated session's input count remained 65. The worker's client input ID occurred once, in its own session. [Task card](https://discord.com/channels/883062752736858153/1575694863855521865/1576029109807751360) · [Worker approval card](https://discord.com/channels/883062752736858153/1576034376393826498/1576034438796804138)

A separate probe ran the same packaged Codex sandbox with read access to its single executable and network disabled. It read and wrote a dummy file in its assigned checkout and confirmed that a sibling file was unreadable. This verifies the runtime fix on this host. A fresh forum run must still demonstrate the receipt approval, evidence delivery and reviewer verdict.

## Unattended run after the runtime fix

On 28 November the installed daemon ran an implementer and an independent reviewer against base `0b59ad27a7d8e67fc4d8664478853a1d9732a937`. The automated launcher used a separate board and an in-process Discord transport. Both workers received the synthetic sample inside their own checkouts. The implementer submitted the patch in entry 7 of task `30025efc-1bc0-47e3-8479-5b9e9a54ba29`. The reviewer applied it and verified all 37 bytes. The evaluator downloaded that entry, applied it to a third checkout, and verified that only the existing regular file `receipt.txt` changed. The workers requested zero approvals.

The coordinator published that exact patch to the adopted guild post through the live board socket. The 230 bytes downloaded from the Discord attachment matched SHA-256 `8bf9139d6fde664ac261368256bbbc905fc6b0ee12c8e515c173dd34e984ae18`. The production bridge created zero bindings for the two isolated workers. Each launch input appeared once, in its assigned worker session, and the unrelated session remained at 65 inputs. [Discord attachment receipt](https://discord.com/channels/883062752736858153/1575694863855521865/1576041842326249654)

A separate unattended run exercised the approval boundary on the same daemon. Worker `01a21fbd-e422-70c0-bfa2-61f64ad9ba7e` requested a one-time `cat` command for a synthetic file outside its checkout. Discordex delivered a reviewable card to the in-process session transport with the correct command, working directory and turn. After interruption the request resolved with zero human decisions. The daemon’s last command item had no final exit code.

Task `e1cf8384-3617-42eb-8907-e5976d8abb1b` repeated the check with a copy into a known destination. The worker requested `cp -- ../../approval-only.txt receipt.txt`. The real turn ended as interrupted while approval was pending. The destination matched the original Git fixture before and after interruption, with SHA-256 `588afed6865bb5f71966a7153a88068341eed69bec281236b720bb26628c985e`. The protected source had a different digest. An authenticated human approval in the live guild remains unverified. [Reproduction commands](configuration.md#launch-codex-workers-from-the-forum)

On 28 November 2026 the local task creator canceled paired task `209aab9d-565d-4e88-b26f-9cb49b4733f7` through the board socket while its implementer awaited approval for the copy. Entry 9 recorded the worker’s confirmation. The daemon history showed one interrupted turn, `01a221e6-7b1b-7951-8220-d0bcd1e94dca`. The approval expired with zero recorded decisions. The receipt retained the original digest above, the run ended, and the board recorded neither a candidate nor a reviewer. Discord delivery used the in-process transport. [Native cancellation probe](../scripts/smoke-swarm.ts)

## Unattended live forum run

On 28 November 2026, Discordex created a post in `swarm-pilot` and supplied a fresh receipt value in a reply. The seed repository contained only a placeholder. The harness read both messages back from Discord and recorded their bot identity on an isolated workspace board. It called the paired launcher programmatically for task `d739d368-b689-498e-b454-d8828bb5083d`. Both workers’ discussion snapshots included the original reply ID. [Task brief](https://discord.com/channels/883062752736858153/1576049740892868773) · [Receipt input](https://discord.com/channels/883062752736858153/1576049740892868773/1576049742952144907)

The implementer supplied the candidate at board entry 8. Discord delivered the 236-byte attachment with SHA-256 `3b2b56b6154bdbb54e4bac278eb96bfa2f2fd6191808acc793f88b9e52deb5d7`. A separate reviewer applied that candidate at the registered revision and checked the file against the forum reply. The evaluator applied the downloaded Discord bytes in a third checkout, verified that only `receipt.txt` changed, and confirmed the exact line plus a single newline. The bot posted the verdict, reacted ✅, and fetched the message to confirm Discord attributed the reaction to it. [Candidate attachment](https://discord.com/channels/883062752736858153/1576049740892868773/1576049903480606890) · [Review and verification](https://discord.com/channels/883062752736858153/1576049740892868773/1576050020703146046)

The production bridge recorded zero session bindings and zero inputs for the two pilot workers. The unrelated session had 65 inputs before and after. Both turns ended with zero approval requests. The live member approval check remains open.

The task creator subsequently canceled the original production task, `e062c758-fcb8-4f1b-9783-72346618a039`. The board recorded `task.canceled` with zero active workers. Its bot-launched replacement, `dfd092ac-4088-460e-b27a-fb72a98c6a66`, completed independent review and verification of the patch downloaded from Discord. It requested zero approvals. [Original post and replacement link](https://discord.com/channels/883062752736858153/1575694863855521865/1576066612178591815) · [Verified replacement result](https://discord.com/channels/883062752736858153/1576066509690634361/1576066760187183186)

### Delivery through the board outbox

On 28 November 2026, two real workers completed bot-launched forum task `8a27aaf7-eaa0-4d36-9a27-91519d7483d5` on the isolated workspace board. The implementer submitted its candidate at entry 8. The board outbox uploaded the patch through `DiscordAdapter.send` and recorded message `1576199107092160642` with attachment `1576199106915737620`. The evaluator fetched that message, matched its File component to the adapter’s upload receipt and downloaded all 236 bytes. Their SHA-256 matched the candidate in the reviewer’s checkout, `6b0f5817763a785dbfd87fa214d514875224b033eb3d565d1dab81584550f00e`. [Delivered file card](https://discord.com/channels/883062752736858153/1576198992851640323/1576199107092160642)

The independent reviewer accepted the patch at base `fc496bc3295e6637287d99218e573701c08fe6da`. A third checkout applied the bytes downloaded from Discord and verified that only `receipt.txt` changed and its contents matched the coordinator’s forum reply exactly. Each worker’s saved turn contained one matching launch input. The production bridge recorded zero bindings and zero inputs for both sessions. The unrelated session had 65 inputs before and after the run. This run requested zero approvals. [Receipt input](https://discord.com/channels/883062752736858153/1576198992851640323/1576198995624329298) · [Verified verdict](https://discord.com/channels/883062752736858153/1576198992851640323/1576199195596038145)

## Restart during a native worker turn

On 28 November 2026 the workspace bridge received the daemon’s turn-started event for the implementer on task `137c4dcf-7b90-431a-bf7f-8768a5c6a783`. The harness shut down its supervisor, bridge, board socket, SQLite store and Codex connection. It constructed new instances in the same harness process, reopened the board database and connected to the running daemon. The recovered implementer finished the original turn `01a21fe3-accb-7402-a6bd-07d18b07054d`. Each worker’s daemon history contained one completed turn with one matching launch input.

The implementer submitted one candidate at entry 7. The independent reviewer accepted that candidate, and the third checkout verified the bytes of `receipt.txt` at base `4edfb376eecea1981413cc1d83bd2f21d8c7ef68`. The patch SHA-256 was `66577c56140d54f1ea4c783557f13cf9f555d933817b246bb0ef2b8f81732bf9`. The production service stayed online, with zero bindings or inputs for these two workers. The unrelated session’s input count remained 65. [Reproduction commands](configuration.md#launch-codex-workers-from-the-forum)

A read-only check of production receipts found eight accepted Discord command approvals from a configured approver with a resolved request and a matching successful command item. None belonged to the member-launched pilot worker. Its only approval reached the reviewable state and ended without a Discord decision. The wider-release check still requires a member approval and independent review on the same forum task.

## Scripted approval and independent review on one forum task

On 28 November 2026, bot-authored task `3eb0a32c-6d92-4721-8125-02cac4fbe11b` passed the autonomous pilot in the existing `swarm-pilot` forum. The coordinator posted a fresh receipt line, and the seed at Git commit `5721cb5e4e3939da1ceb02e227fc8dbd2362a9b6` contained only a placeholder in `receipt.txt`. [Task brief](https://discord.com/channels/883062752736858153/1576203142151012464) · [Coordinator’s receipt](https://discord.com/channels/883062752736858153/1576203142151012464/1576203145607122975)

- **Approval and implementation.** The isolated board recorded exactly one decision by `fixture-approver`, for the fixture request representing `cp -- ../../fixture-receipt.txt receipt.txt`. The fixture performed the file copy, recorded one successful command item and submitted one candidate at entry 8. The fixture handled the approval locally. The native worker requested zero approvals.
- **Independent review.** The shared Codex daemon recorded one completed reviewer turn, `01a221fc-589e-7150-8179-04358723289e`, in session `01a221fc-5804-7ee3-a1fb-5e226f7eb301`. Its commands checked the candidate digest, applied the patch to the pinned revision in a separate checkout and compared the resulting file with the attributed forum reply. [Reviewer verdict](https://discord.com/channels/883062752736858153/1576203142151012464/1576203248421965965)
- **Discord delivery.** The normal board outbox uploaded a 170-byte patch as attachment `1576203152242253865`. The pilot matched the Discord File component to the stored upload receipt and downloaded it. Its SHA-256 was `2a68b7e6745baae6168512eadb5a4e4617cda2c6f103aea8d4a7cc214e95f001`, matching the reviewer’s copy. Applying the download in a third checkout modified only `receipt.txt`. Its 43 bytes matched the forum input, including the final newline. A separate read-back fetched the same attachment and verified the same digest. [Delivered patch](https://discord.com/channels/883062752736858153/1576203142151012464/1576203152225607755)
- **Isolation.** Each worker history contained exactly one launch input with its assigned ID. A read-only check found zero production bindings, inputs or approvals for either pilot worker. None of the four forum messages appeared as a production session input. The unrelated session sampled before launch had 65 inputs before and 65 afterward.

The run directory is `.cache/swarm-poc/auto-0GCZPV/`. Its `result.json` correlates the fixture decision, reviewer and Discord upload. `verification.json` records the independent read-back and routing counts. The autonomous criterion passed. Genuine member approval remains open for wider rollout. [Reproduction command](configuration.md#launch-codex-workers-from-the-forum)

The shared checkout passed all 242 Bun tests, including the 13 swarm scenarios. TypeScript checking, the Bun build and `git diff --check` also passed.

The pilot covered a handoff within one reviewed task. A subsequent [dispatch recovery check](swarm-delivery.md#worker-dispatch-recovery) exercised a lost send, a lost acknowledgement and cancellation at capacity one. The full suite passed 245 tests after the change. The pilot also exposed a gap in code transfer across separate tasks. The [delivery record](swarm-delivery.md) tracks that work and the remaining product checks.

## Forum regression after dependent checkout support

On 28 November, task `256c9eab-e7f5-4165-90ed-36e2c73c50a4` repeated the scripted approval and independent native review in the pilot forum. One fixture decision released the copy. The normal outbox delivered the 170-byte patch from entry 8. The evaluator fetched the file component, confirmed SHA-256 `65d1ba7f4690690b8acf763bbcca0fe78387e84b28e66b08446ba919c48eef96`, applied it in a separate checkout and verified the receipt bytes. Each worker history contained just its matching launch input. The native reviewer requested zero approvals. [Delivered patch](https://discord.com/channels/883062752736858153/1576213306941767813/1576213312872644682) · [Reviewed result](https://discord.com/channels/883062752736858153/1576213306941767813/1576213431579705395)

The smoke command now captures isolation during the run. A read-only check found zero production bindings, inputs and approvals for these workers and zero production inputs matching the forum messages or launch IDs. An unrelated bound session had 106 inputs before and after. The workspace-local result is `.cache/swarm-poc/auto-lUKcvq/result.json`. The separate four-session native run verified the code handoff between two tasks. [Isolation check](../scripts/swarm-isolation.ts) · [Dependent task evidence](swarm-delivery.md#reviewed-changes-across-tasks)

## Plan import in the pilot forum

The two-task upload, duplicate Apply, dropped summary acknowledgement, scripted approval, independent patch review and production isolation were verified together on task `bd2b49ae-7440-4f0e-84ae-ad0fbcae56e4`. Repeat with `bun scripts/smoke-swarm.ts --forum-plan-fixture` against the designated pilot configuration. The delivery record includes the uploaded JSON, recovered summary, patch and verdict. [Evidence and reproduction](swarm-delivery.md#task-plans-and-editable-prerequisites)

## Assigned worker evidence and handoff

The assignment pilot recovered a worker’s original Discord attachment after losing the send acknowledgement, using a single creation POST. After independent patch review the designated agent claimed its plan step, verified both hashes and released the next step. The delivery record includes the forum links and production isolation checks. [Receipts and reproduction](swarm-delivery.md#assigned-workers-and-owner-holds)

### Private queue and task labels

The combined queue pilot exercised the mobile label editor, twin **Take next** clicks, one scripted approval, a native independent reviewer and a credentialed worker claiming its labelled dependent. The evidence record identifies the Discord attachment and verdict and reports the production routing counters. Repeat with `bun scripts/smoke-swarm.ts --forum-queue-fixture` in the configured pilot forum. [Receipts and checks](swarm-delivery.md#labelled-work-and-the-private-ready-queue)

### Native and worker reactions

The forum pilot combined a real native Discord reaction and an enrolled worker’s reaction on a single evidence attachment. After the bot removed its native reaction, a new reader recovered the worker’s remaining membership. The same task then passed scripted approval, independent review, Discord patch read-back and production isolation checks. [Forum evidence and reproduction](swarm-delivery.md#native-and-worker-reactions)

### Shared task notes

In the notes pilot, a scripted Discord upload and a credentialed worker edited the same post’s versioned Markdown through the local upstream Board backend. The independent reviewer accepted the Discord-delivered patch on that task. The cold restore recovered both note revisions using a packaged CLI. [Checks, receipts and reproduction](swarm-delivery.md#shared-markdown-notes)

### Draining an active worker pair

On task `1d1178ff-82c9-4a07-b63f-cba0f8cbf3f0`, a scripted operator drained the forum with one active claim. The paired Codex reviewer finished before the wait returned. Reopening admitted the assigned dependent. A stopped snapshot staged three task roots on upstream Board and repeated with the same fingerprint. [Evidence and reproduction](swarm-delivery.md#draining-workers-and-staging-task-state)

### Searching for shared evidence

The pilot’s private Discord search and credentialed CLI found the same evidence entry in the live task post. The directory found the post title and the participating agent’s name. Ending the assignment removed worker search access. One scripted approval, a real independent reviewer, Discord patch read-back and the unrelated-session audit completed on the same task. [Receipts and reproduction](swarm-delivery.md#private-search-and-participant-directory)


### Private chat and a decision on the same task

A scripted owner and an enrolled agent exchanged private messages, then the Inbox delivered one answer back to the same chat message. The nine public messages in the pilot post passed the private-content check. A real independent Codex reviewer accepted the patch downloaded from Discord. The unrelated session stayed at 106 inputs. [Receipts, identities, digest and reproduction](swarm-delivery.md#private-agent-chat-and-inbox-destinations)


### A restricted channel in a named local Board

A scripted operator shared the reviewed patch digest in a private logical channel. A paired worker could see that Board and posted an attributed read-back after receiving a grant. Revocation withdrew access, including when the operator replayed an old confirmation. A stopped copy retained both the messages and the withdrawal. [Pilot identities, message IDs and recovery procedure](swarm-delivery.md#named-boards-and-private-channels)


### Reviewed patch through the standard SDK and private mobile download

A fresh scripted approval, independent Codex review and third checkout verified the 170-byte patch delivered in the pilot forum. The published Board SDK attached those bytes to an attributed reply on the same task's private Board. The private mobile download handler returned the identical digest. Grant withdrawal denied the next SDK fetch. Nine public messages and the unrelated session passed the isolation checks. [Evidence, conformance and reproduction](swarm-delivery.md#standard-clients-on-a-named-board)

## Mobile run guidance and independent review

Run `0d1ad209-b430-4fff-bac1-fde096ca55f0` completed in the designated `swarm-pilot` forum on task `a5a03729-b754-8918-a333-89c97552a54f`. A scripted launcher opened the public run card, selected the task and submitted guidance through the private modal. The bot posted the guidance at entry 13. The fixture approver accepted one receipt-copy request. The fixture implementer delivered a patch, then the supervisor restarted before it reserved the independent reviewer. [Run card](https://discord.com/channels/883062752736858153/1576550162166186136/1576550187936251909) · [Published guidance](https://discord.com/channels/883062752736858153/1576550162166186136/1576550277614542949)

The real reviewer, Codex thread `01a226eb-64db-7732-9949-7a79637988a7`, reported the marker `guidance-4089cfea` in its verdict. It applied the patch, checked that only `receipt.txt` changed, and verified all 43 bytes including the trailing newline. The 170-byte Discord attachment `1576550478232158358` matched patch SHA-256 `1c39738d3377024a0b6b1de3618dff31b4d9acbdc07cf550d42db951348db48a`. The dependent task `de1e8591-1a8d-8b3d-a0cd-f6f40383eeb3` ran from checkout `c923a425d2583e72d9e7fc3014f518680a197202` and independently reported the receipt digest `f9c026d50080b5de3a384452c6fbfce8b222707851eae05f3e7c34d17587ec14`. [Discord patch](https://discord.com/channels/883062752736858153/1576550162166186136/1576550478454460466) · [Reviewer verdict](https://discord.com/channels/883062752736858153/1576550162166186136/1576550491616452849)

The packaged CLI recovered the sealed writer in a disposable directory. The verifier downloaded the patch again and checked the permanent card, guidance message, original author, reviewer verdict, dependent task and two run members against their restored receipts. Production recorded zero pilot bindings, inputs, approvals and routed messages. The unrelated session’s input count was 106 before and after. The launcher and approver were scripted. Genuine member sign-off remains an operator decision. [Reproduction](configuration.md#manage-a-pipeline-run-from-discord)

An earlier attempt in post `1576548969792671866` recorded the approval and accepted candidate, then its observer timed out waiting for the managed writer during Discord delivery. That attempt ended without an independent verdict. Its original run card was updated to **Failed**, and its registry has zero active workers. The writer now queues in-process requests before they compete for the cross-process lock. The fixture exercises a delayed Discord acknowledgement beyond the old timeout and requires the waiting reader to return the committed reply. [Closed first run](https://discord.com/channels/883062752736858153/1576548969792671866/1576548989011099690) · [Run acceptance](swarm-delivery.md#guidance-for-the-next-worker)

## Steering a real reviewer from the run panel

Run `ba9038a4-36c6-485f-ac6d-9160cf8550c9` exercised the mobile control on task `98fd683d-2415-8c9f-a40f-c81e1ffe93ab`. A scripted launcher selected the independent reviewer in the run panel while its Codex turn was active. Submitting the same form twice produced one additional user message in reviewer thread `01a226fe-c9dc-7b22-a863-e6cc2869298d`, turn `01a226fe-d061-7a82-925a-7d96afe3e109`. The implementer’s transcript contained only its launch. The forum work log recorded **Accepted** at entry 19, with the launcher and worker identities. The private instruction was absent from task history and the Discord receipt. [Run card](https://discord.com/channels/883062752736858153/1576555491541389413/1576555508846825533) · [Steering receipt](https://discord.com/channels/883062752736858153/1576555491541389413/1576555851437711361)

The fixture approver accepted one implementer request. The real reviewer checked the candidate and issued its verdict on the same task. A separate checkout applied the 170-byte patch downloaded from Discord. Its SHA-256 was `e5002fedad28f035bae410572fdd35ff2dc50fee779ecb68ebb97fe4560cfc51`. A dependent worker consumed the reviewed revision. The Linux release recovered the sealed Board writer and the verifier read the Discord receipt, verdict and patch again. Both isolation checks found zero matching production bindings, inputs, approvals and routed messages. The unrelated session stayed at 106 inputs. [Discord patch](https://discord.com/channels/883062752736858153/1576555491541389413/1576555833029034047) · [Reviewer verdict](https://discord.com/channels/883062752736858153/1576555491541389413/1576555856625930316) · [Dependent task](https://discord.com/channels/883062752736858153/1576555496167710900/1576555603730505790)

The forum, published messages, patch attachment and independent reviewer were live. The member interaction, approval, implementer and worker-session channel permissions were scripted. The pilot kept all live Discord writes in the designated forum. Genuine member sign-off remains a deployment decision.

Two earlier attempts exposed timing assumptions in the verifier. One observed a sent worker before its turn ID was committed. The original run was stopped and its original card was checked with zero active workers. In the second, the review completed and the verifier expected only the launch message in the reviewer's transcript. The passing verifier waits for the persisted turn ID and requires exactly the launch and the correlated steer on the reviewer turn.

Repeat with `bun scripts/smoke-swarm.ts --forum-run-steer`. After `bun run build:release`, run `bun scripts/swarm-native-review.ts .cache/swarm-poc/auto-Bxhfvw dist/releases/discordex-linux-x64` for the recorded pilot, or substitute the directory printed by a new run.

## An enrolled worker joins a dependent task

The pilot exercised two tasks in the existing `swarm-pilot` forum. On prerequisite `d9dbe1e0-9a88-8195-a395-067c9575716f`, `fixture-approver` accepted the implementer’s receipt-copy command. An independent Codex reviewer verified the submitted changes on that same task. The pilot downloaded its 170-byte patch from Discord and applied it. SHA-256 was `dfa61b610c0d41fc373c14bfa3ad3e5562aedec8a2a749625191174c5348bb25`. [Prerequisite patch](https://discord.com/channels/883062752736858153/1576562060240752741/1576562264256028672) · [Independent verdict](https://discord.com/channels/883062752736858153/1576562060240752741/1576562280408027247)

On dependent task `a4e7efd7-6bf2-89f9-a210-19558e4b364e`, the fixture paired a fresh local worker, invited it at launch through the run interaction, claimed with its credential and renewed. The launcher owned this enrollment. The checkout at `2d1d9692e53909093a676fba1a62b3f52144fa69` contained the prerequisite’s reviewed `receipt.txt`. The worker created `digest.txt` and submitted its patch twice. One attachment was published at task history entry 22. Reviewer thread `01a22717-a552-71a0-b352-5946e036b772` independently checked that submission. The verifier downloaded the 192-byte patch, applied it in a third checkout and compared the new file with the SHA-256 of the inherited receipt. Patch SHA-256 was `4cb329a0b0eacc9b620b081733f1435e6b19de2f24c78677846b3c1a534775f1`. [Joined worker’s patch](https://discord.com/channels/883062752736858153/1576562065844347022/1576562474063499445) · [Reviewed dependent task](https://discord.com/channels/883062752736858153/1576562065844347022/1576562083682844784)

The Linux executable recovered the sealed writer in a disposable directory. The verifier checked the recovered worker, enrollment owner, reviewed task and upload receipt, then downloaded both Discord attachments again. The live and recovered checks each found zero matching production bindings, inputs, approvals or routed messages. The unrelated session’s input count stayed at 106. The forum messages and reviewers were live. The approval, launcher and local implementers were scripted. Separate-owner consent and competing claims were exercised on both writers in the Bun suite. Genuine member sign-off remains a separate deployment decision.

An earlier attempt finished all four jobs, then its isolation check required every worker to have a Codex session. The corrected check requires exactly the enrolled worker to have no session and verifies the other session IDs are distinct. The first cold verifier also assumed Discord duplicated the file in the top-level attachments list. The passing verifier matches the stored upload receipt to the Discord File component and downloads its bytes.

Repeat with `bun scripts/smoke-swarm.ts --forum-run-join`. After `bun run build:release`, use `bun scripts/swarm-native-review.ts .cache/swarm-poc/auto-DwUaJZ dist/releases/discordex-linux-x64` to recheck this pilot, or supply a new evidence directory. [Run join acceptance](swarm-delivery.md#acceptance-for-joining-a-run)

## Automatic planning in the pilot forum

A scripted launcher used `/codex run plan` for a one-file change in a disposable repository. Planner thread `01a2272c-a5dd-7200-a016-f823bf22dcdb`, turn `01a2272c-b68a-7540-a023-c188e2c2cb7e`, inspected the checkout and returned one task. Discord accepted its forum post. The fixture dropped that acknowledgement before Discordex could store the ID. Recovery found the original bot-authored starter at `1576568367832113234`. The root planning task completed after the child was adopted. [Run summary](https://discord.com/channels/883062752736858153/1576568210571141160/1576568245484265473) · [Recovered starter](https://discord.com/channels/883062752736858153/1576568367832113234/1576568367832113234)

The implementer and independent reviewer each ran in a separate Codex session and checkout. On task `4bb50ee9-879d-8d6a-a3bb-5ad1c6c2d4e7`, reviewer `01a2272e-004e-7543-8d62-7045fe17cca0` approved the implementation. The verifier fetched the 214-byte patch from the task post, applied it in a fresh checkout and checked the exact contents of `receipt.txt` and the changed-file list. SHA-256 was `bebf2824652e44ebaaf73c17e5681411ebfc050eeb4581bb4a54f332925860eb`. [Discord patch](https://discord.com/channels/883062752736858153/1576568367832113234/1576568619905716384) · [Reviewed task](https://discord.com/channels/883062752736858153/1576568367832113234/1576568422505128098)

The release executable recovered the sealed native writer. The restored database identified the same planner turn, generated task, two completed run steps, implementing worker, reviewer and upload receipt. The verifier downloaded and applied the attachment again. Both production checks found zero matching bindings, inputs, approvals or routed messages. The unrelated session held at 106 inputs. All three Codex workers and both forum posts were real. This pilot exercised planning and review. The separate scripted approval pilot remains the evidence for tool approvals. [Scripted approval on a reviewed task](#scripted-approval-and-independent-review-on-one-forum-task)

Reproduce with `bun scripts/smoke-swarm.ts --forum-run-plan`. After `bun run build:release`, run `bun scripts/swarm-generated-plan.ts .cache/swarm-poc/auto-xwmg3S dist/releases/discordex-linux-x64` to check the recorded result or substitute the directory from a fresh pilot. [Source and native acceptance](swarm-delivery.md#automatic-pipeline-planning)

## Pipeline pull request publication

On 29 November 2026, run `6c0fbdf8-5349-4a8c-bb34-8423cf09a5c1` exercised the publish option through a scripted Discord interaction. One scripted tool approval released the fixture implementer. A separate Codex reviewer, session `01a22748-01d9-7250-9fb9-6d3a836275e9` and turn `01a22748-09d3-79b1-9f0c-0e7182d2655e`, verified the accepted patch and the guidance from the original post. The chat, forum upload, independent review and Git repository were live. A local fixture answered the GitHub App and REST requests. [Run card](https://discord.com/channels/883062752736858153/1576575541845164215/1576575573147394139) · [Discord patch](https://discord.com/channels/883062752736858153/1576575541845164215/1576575958973026305) · [Reviewer verdict](https://discord.com/channels/883062752736858153/1576575541845164215/1576575988068909238)

| Receipt | Read-back |
| --- | --- |
| Task | `8c85c838-06a0-897e-a598-af040abb1aa0` |
| Discord attachment | `1576575958780084275`, 170 bytes, SHA-256 `00b48e9550a7c0feef4778eaf9092b7bc7a55dd3a1620fa6b5536ad08aa5947d` |
| Git | Parent `7b666a81bd5084a7ee7c63a5eb622592db697c02`, head `55e59f0b9843c3e543558750cf473b92b6c6f1c3`, tree `9341b5f54c0dff7f6aaffe977c268f436b242331` |
| Forge | One draft PR, number 1, with one reviewer comment, ID 1001. Both carried the original task identity. The comment named the immutable head and patch digest. |
| Recovery | The fixture discarded the branch, PR and comment acknowledgements. Reconciliation recovered each write. The release CLI recovered the sealed Board into a separate directory. A new Discord download applied to a fresh Git index reproduced the remote tree. |
| Isolation | The production bridge recorded zero pilot session bindings, inputs, approvals or routed messages. The unrelated session had 106 inputs before and after. A dependent worker verified the original reviewed checkout. |

Reproduce with `bun scripts/smoke-swarm.ts --forum-run-pull-request`. For this run, the cold check is `bun scripts/swarm-native-review.ts .cache/swarm-poc/auto-XJzK1u dist/releases/discordex-linux-x64`. The local evidence includes the Git objects, the fixture's REST journal, the sealed Board receipts and `result.json`. Real-member sign-off and publication to a real GitHub installation remain operator decisions. [Pipeline configuration](configuration.md#publish-pipeline-pull-requests) · [Denial and restart checks](swarm-delivery.md#acceptance-for-pipeline-pull-requests)

A second guild run restarted the supervisor separately after losing each of the three forge acknowledgements. It recovered draft PR 1 and comment 1001 for task `b1fd2e79-beb7-8c65-a2b3-dec690d125a6`. Reviewer session `01a22753-dbd4-75d0-a31a-349dc255c962` completed turn `01a22753-e2f0-7c62-855c-602edaa1c856`. The Discord download had SHA-256 `29391d8629c9748157facb4a511540c96a07fb1366c5a72333aa1dc0c8adcd60` and reproduced the tree of commit `96f53e754017957ce9b08866feac7c7183006b13`. The unrelated session remained at 106 inputs and all four production routing counts were zero. Its evidence directory is `.cache/swarm-poc/auto-JMSUM9`. [Patch](https://discord.com/channels/883062752736858153/1576578821828640950/1576579225228677302) · [Verdict](https://discord.com/channels/883062752736858153/1576578821828640950/1576579244572680339)

### Read-only repository review

On 29 November 2026, run `6fabbba8-dc70-4b30-b76b-ca59d85750ad` reviewed disposable revision `a07cb74d54325f93c513cff23527e2ea5c20002f` in the existing `swarm-pilot` forum. A scripted launcher started the Review through the Discord adapter. All three workers used separate real Codex daemon sessions and read-only checkouts. [Completed run card](https://discord.com/channels/883062752736858153/1576584300244107438/1576584323790803032)

| Stage | Board task | Codex session | Accepted turn |
| --- | --- | --- | --- |
| Finder | `1018482c-2147-834e-a6fc-dc2afd3a664b` | `01a22767-501b-7b52-8563-2fb1f3277f3d` | `01a22767-585a-7f80-8e07-49f57cdc088d` |
| Verifier | `57151f74-e574-8ac8-a96a-58107ad0a20c` | `01a22767-dcec-7aa3-b86a-6d554c1713a5` | `01a22767-eee8-7720-8ac7-bb1f10533cf2` |
| Reporter | `b5992704-a181-87e3-a854-d072eae024be` | `01a22768-672a-79f2-b3a6-d897e92a4666` | `01a22768-8889-7df2-9240-3064a5c3f3bd` |

The verifier confirmed that the half-open interval `[3,3)` incorrectly returned length 1 at `range.ts:2`. The harness read back both adopted Discord task cards and the public **Read report** control. It pressed that control with a scripted interaction and captured the private attachment bytes from the adapter reply. The report SHA-256 was `c4b47ea0df8670c746ba13add9e393a34136dc8f319ba032c91b7ab1c8c01f89`. The production bridge recorded zero pilot bindings, inputs, approvals and routed messages. The unrelated session stayed at 106 inputs. Evidence is in `.cache/swarm-poc/auto-6GVD4O`. [Finder post](https://discord.com/channels/883062752736858153/1576584329956429984) · [Verifier post](https://discord.com/channels/883062752736858153/1576584348587790448)

A second pilot added a focused pass over `range.ts` through `/codex run area` while run `8749653b-dd46-4415-b0ee-8c125d7ac02b` was active. Five real daemon sessions reviewed revision `2333054e2c5388f3a5e5c420ab6d414298df2ef1`. Both verifiers independently confirmed the same medium-severity error. Reporter `01a22774-2382-75a0-994b-5c501039d9b3`, turn `01a22774-3370-7653-8db5-72414cd79eb3`, grouped citations `1.1` and `2.1` into one issue and proposed removing the trailing `+ 1`. A sync read during reporter startup returned the daemon’s “not materialized yet” response. The reporter continued in the same session and produced its final receipt. [Completed run card](https://discord.com/channels/883062752736858153/1576587121723056279/1576587146566049896) · [First verification post](https://discord.com/channels/883062752736858153/1576587183085719572) · [Added verification post](https://discord.com/channels/883062752736858153/1576587231311958227)

The private interaction attachment was 3,090 bytes, SHA-256 `f0853484b9927252f122338efe2e6cd6162e47d6bac20ba5cc4ee04e5a862557`. All ten pilot Discord identifiers and five sessions were checked against production. Routing counts were zero and the unrelated session stayed at 106 inputs. The packaged Linux x64 CLI recovered disposable copies of both sealed pilots. The restored reports matched both original attachment hashes. Evidence for the second run is in `.cache/swarm-poc/auto-p8VBSX`.

The daemon history confirmed that both verifiers opened the pinned Git blob themselves. Each ran `git show 2333054e2c5388f3a5e5c420ab6d414298df2ef1:range.ts | nl -ba` successfully in its own turn. The source-read items were `exec-b005d546-3d9b-4d84-a371-82de1bd57974` and `exec-2437885a-3baf-4668-b9b2-3e3d890610e8`. Repeat the read-back with `bun scripts/swarm-review-scenario.ts .cache/swarm-poc/auto-p8VBSX dist/releases/discordex-linux-x64 --daemon`. It checks the original worker marker, user input ID, terminal turn and source line returned by a successful command.

### Observed run budget

A scripted launcher set `budget-tokens` to 1 through the Discord run command in the existing `swarm-pilot` forum. Run `e333a963-432e-40f4-acc6-56c06f31595e` stopped its only worker at the first reported threshold crossing. The daemon’s final observed total was **15,010 tokens**, an overshoot of **15,009**. No reviewer was launched. This pilot used a real Codex turn and the native Board writer. [Stopped run card](https://discord.com/channels/883062752736858153/1576592160638378106/1576592174617726987) · [Task card](https://discord.com/channels/883062752736858153/1576592160638378106/1576592184067756185)

| Receipt | Verified value |
| --- | --- |
| Board task | `2f660b54-e4d4-8f4b-ad1e-782e469683bf`, failed, lease released |
| Worker input | `3a245b70-c3f8-434b-9b29-82b49c2c9846` |
| Daemon session | `01a22783-c429-76f3-ade6-4f7398a625a2`, with a worker marker matching that input |
| Accepted turn | `01a22783-d2df-70e0-a6f2-615b89c88474`, interrupted |
| Isolation | Zero production pilot bindings, inputs, approvals and routed messages. The unrelated session stayed at 106 inputs. |

The Linux x64 release CLI recovered the sealed writer into a fresh directory. The verifier checked the restored task and budget, read both Discord cards, and independently checked the interrupted turn and launch input against the daemon. Repeat that read-back with `bun scripts/swarm-budget-pilot.ts .cache/swarm-poc/auto-5rFLlx dist/releases/discordex-linux-x64`. To run a fresh pilot, use `bun scripts/smoke-swarm.ts --forum-run-budget`. The native and estimated dollar paths have disposable provider coverage. The live daemon supplied token measurements for this pilot. [Budget design and verification](swarm-delivery.md#acceptance-for-run-budgets-and-cost-reporting)

### Model-selected Pipeline

On 29 November 2026, the scripted Discord launcher searched the live model catalog and selected **gpt-6.2-sol · xhigh**. Run `7941c210-a927-46ea-87b3-535295b705a7` planned one change, recovered its generated post after a lost Discord acknowledgement, and completed independent review on that same task. The daemon confirmed those settings and a completed, correctly attributed turn for each of the three sessions. [Completed run](https://discord.com/channels/883062752736858153/1576600765450035240/1576600794680135835) · [Task](https://discord.com/channels/883062752736858153/1576600983704830032/1576601045227020319) · [Discord patch](https://discord.com/channels/883062752736858153/1576600983704830032/1576601228702515440)

| Role | Daemon session | Accepted turn |
| --- | --- | --- |
| Planner | `01a227a3-12eb-7bd2-9023-4f878f1060c1` | `01a227a3-1b6b-71e2-a1d8-17604d2bf229` |
| Implementer | `01a227a3-fea8-70b1-aa79-3cf9125ae53f` | `01a227a4-057e-7553-a82b-fe6728e220a9` |
| Independent reviewer | `01a227a4-a245-7681-9d80-8bb82c8e45c5` | `01a227a4-ab07-7320-b21b-8863debe340a` |

The reviewed attachment `1576601228480090113` was 148 bytes with SHA-256 `246cf2b7e6051a12bbfcf8e2040c7ad592d26999a5a91f537c65368958d1e14b`. The reviewer verified the candidate digest, applied the patch in its own checkout and compared `receipt.txt` with the requested bytes. The successful byte comparison is command item `exec-7acee96d-41c9-4196-a9d7-ba43e41e6bb0`. A fresh download from Discord applied to a separate clone produced exactly the same file. The release CLI recovered the sealed Board, and the verifier checked the stored model selection, three daemon sessions, public card, reviewed attachment and reviewer’s working tree again. Production recorded zero pilot bindings, inputs, approvals and routed messages. The unrelated session stayed at 106 inputs.

Repeat the guild workflow with `bun scripts/smoke-swarm.ts --forum-run-model`. Repeat the cold read-back with `bun scripts/swarm-generated-plan.ts .cache/swarm-poc/auto-hYJ18c dist/releases/discordex-linux-x64`. The launcher interaction was scripted. The three workers, Discord post and downloaded attachment were live.

Three earlier attempts interrupted their owned turn when a real approval request arrived. The first reviewer tried to move its handoff attachment so that a Git status check could pass. The second implementer tried to edit Git excludes after producing its transport file. The third reviewer tried to update the protected Git index. The daemon confirmed all three interrupted turns. New reviewer inputs live in checkout metadata, and the planner and implementer now distinguish the checks on repository changes from the later handoff. The successful pilot exercised working-tree checks in the sandbox and an index check in the host’s independent verifier. [Design and recovery tests](swarm-delivery.md#model-selection-for-supervised-runs)

| Interrupted attempt | Evidence directory beneath `.cache/swarm-poc/` | Daemon turn |
| --- | --- | --- |
| Reviewer requested moving the patch | `auto-C6A8eQ` | `01a22797-cc54-71a3-8ca9-7ce144389873` |
| Implementer requested editing Git excludes | `auto-lNJbO7` | `01a2279c-a93a-7433-a60b-62fc4e5654db` |
| Reviewer requested writing the index | `auto-MYvhwR` | `01a227a1-02a3-7343-bc81-f11ef793c962` |

The failed fixture databases preserve the last supervisor snapshot before teardown. The terminal status in the table was read separately from the daemon after interruption.

## Reviewed Factory onboarding

The pilot adopted two real posts in the existing `swarm-pilot` forum. A scripted interaction proposed each disposable Git repository. After a bridge restart, the bot opened the private review in the same post and accepted the mapping through the normal button handler. It checked the configured bot’s live guild permissions on each read and write. The GitHub endpoint received signed fixture deliveries over loopback. The pilot used a separate bridge registry with its own listener and a disconnected Codex socket.

| Mapping | Forum read-back | Provider read-back |
| --- | --- | --- |
| `fixture/factory-alpha` · repo 1801 · installation 7101 | Task `2cc9e7e8-aeac-8683-a814-15fb89b82f9a` and proposal `38e70b98-1119-4184-b233-0472b7087709`. [Task card](https://discord.com/channels/883062752736858153/1576606704559333496/1576606722192183398) | Delivered issue 7, restarted and replayed the original delivery. The private view recorded one action by GitHub user 379. A signed repository removal then withdrew access. |
| `fixture/factory-beta` · repo 1802 · installation 7102 | Task `7f6ed884-ea96-845a-a84c-08c96a691517` and proposal `10e97783-b3b1-4ee1-a020-c01c68082613`. [Task card](https://discord.com/channels/883062752736858153/1576606748217704569/1576606754756886651) | PR 7 retained Git head `6bef4fa09fb244c0458583b01d27ca953b0ecb88`. Alpha’s withdrawal left Beta as the sole visible repository and open PR. |

Reading the other post’s repository through either work item returned unavailable. Each Discord post contained the bot’s starter and task card. The imported titles appeared only in the private controls. The production bridge contained zero bindings and approvals for those destinations and zero inputs for the pilot message IDs. The unrelated bound session had 106 inputs at both ends of the cold verification.

The first harness invocation stopped before posting because it sent a host-only staging command to the board socket. The next used the public CLI with the fixture configuration and completed onboarding, callback replay and withdrawal. Sealing then required draining the native writer. The verifier resumed from that registry, checked both Discord cards, drained and sealed the writer, and recovered it with the standalone Linux CLI. The recovered registry returned Beta’s verified head and continued to deny Alpha’s retired mapping.

Run `bun scripts/swarm-factory-pilot.ts` for a new pair of posts in the authorized forum. For a repeat without creating posts, use `DISCORDEX_ACCEPTANCE_BINARY=./dist/releases/discordex-linux-x64 bun scripts/swarm-factory-pilot.ts --verify .cache/swarm-poc/factory-qKPsFZ`. The local `verification.json` records the delivery IDs, body digests, repository heads, overview, recovery and isolation observations. Genuine member sign-off and a real GitHub installation are separate rollout decisions. [Fixture and verification](../scripts/swarm-factory-pilot.ts) · [Acceptance cases](swarm-delivery.md#reviewed-github-imports)
