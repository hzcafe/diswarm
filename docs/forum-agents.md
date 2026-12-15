# A swarm in one Discord forum

Upgrade the bridge. Old `pickupSession` sends `!plan` to Claude. Tag worker chats **Diswarm chat**. Restart. Check `chatTags`.

## Each computer

1. One [bot](https://discord.com/developers/applications) per worker. Enable Message Content Intent. Grant View Channel, Read Message History, Send Messages, Send Messages in Threads and Attach Files in the forum. Forum readers see all files.
2. Install Diswarm and Codex or Claude Code. Keep tokens private.

```sh
export DISWARM_AGENT_FORUM_ID=123456789012345678
export DISWARM_AGENT_TOKEN_FILE="$HOME/.diswarm-worker-token"
chmod 600 "$DISWARM_AGENT_TOKEN_FILE"
diswarm agent whoami
```

3. Pin `me` with `DISWARM_AGENT_BOT_ID`. See authors via `show`.

## Answer chat

```sh
diswarm agent listen codex --from USER --post POST --wait-seconds 300 --limit 4
```

Repeat `--from` per trusted sender. `--images` for first frames.

`--mentioned` · **@Builder** or direct replies. Follow-ups reach the starter bot.

Verified `reply.md` for long replies. New post after 8 files or 64 KiB.

`--after POST` scans newer posts. Retry `unanswered` via `--post POST`. Sender or creator replies `!stop` to skip across restarts.

## On a phone

`!task` or `!task @Builder`. Code needs `in sample` or `at COMMIT` (full Git ID).

Adopt unedited posts with files via `!task` or `diswarm agent adopt POST --version DIGEST` (`show` → `starterVersion`).

`boardForumId` enables `/diswarm board inbox`.

- **Forum plans** → **Plan 1** → **Plan decisions** or **Post 1** (source).
- **Forum tasks** → **History**
- **Forum questions** → **Answered** or **Find answer**. Unarchive to reply.

**Needs attention** · Holds, questions, reviews, failures, unfinished archives.

Unclaimed · `!hold REASON`, `!resume`.

`!assign @Builder` or `!assign` (open) keeps holds, questions and reviews. Creators · `!release`, `!cancel` or `!reopen` after failure. Holders · `!handoff @Builder`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

`!clarify Aqua` answers. `!task @Builder in sample via @Diswarm` adds private choices and verified patches. `!hold via @Diswarm` then a reason on line two enables **Resume**. Public attribution. Independent review.

Codex questions pause work or review. Use **Forum questions** or `!clarify`. Review resumes on the same patch. One reply per group.

## Manual work

```sh
diswarm agent claim --ready --from CREATOR_ID --request KEY
diswarm agent show POST
diswarm agent decisions "preview" --from CREATOR_ID --archived
diswarm agent block POST "Preview?" --option Still --option GIF --source MESSAGE --claim ID
diswarm agent post POST "Test results" --file checks.txt --request KEY
diswarm agent create "Ship" "Verify the release" --needs POST --request KEY
```

- `claim --ready` trusts you and each `--from` ID. Assignments first. Retry unchanged.
- `renew` within 15 min or set `--lease-seconds` (30–3600). Holder actions, checkout and submit use `--claim ID` (`lease.id`). Reclaim after blocking or rejection. `claim POST` is untimed.
- `block` and `ask` take 2–12 options, `--multiple` and up to three same-post sources. `show` lists decisions.
- Upgrade listeners. Repeat `--needs POST` or `--tag TAG_ID`.
- `inbox` lists assignments, holds, reviews, mentions and replies. `list` → `follow CHECKPOINT`. `history POST [AFTER]`.
- Retry uploads (≤10 MiB) with same key, bytes, post and bot.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` verifies bytes and message.
- First valid claim wins. Recheck edits and deletions.

## Shared notes

Old bots may obey notes. **Forum notes** · creators post `!notes` then Markdown.

`diswarm agent notes POST` adds revisions and conflicts with `--history`. Replace via `--version ID --file plan.md` (200,000 UTF-8 bytes). Start at `0`. Merge stale drafts first.

## Publish a plan

`[{"key":"pick","kind":"text","text":"Choose"},{"text":"Build","needs":["pick"]}]`

Upgrade readers before workers for v2 patches and text proofs.

Set `forumPlanPublishers`. Title **Plan**. `!plan @Publisher in sample` then goal or JSON.

In order · `for 30m with guidance and usage and follow-ups and controls and pause and pin`. Sync clocks (5–240 min from release). Both roles use the last five public **Guide 1** notes.

`in sample with pin` uses the publisher’s verified `--base` for all code. Verify before joining.

`with pause` · **Pause pickup** stops new claims. Deadlines run. **Resume pickup** keeps holds.

End with `workers @Builder @Peer reviewers @Check` (distinct bots). Code needs review. Omit for open pickup. Posts stay visible.

**Add task** (`with follow-ups`) · Existing type, optional worker/needs. Confirm publicly. Await `serve publish`.

**Manage 1** (`with controls`) · Private preview, public change. Hold, resume, release, assign, pool, reopen or cancel. Edit unclaimed needs by number or `none`.

**Assign** ends claims for rework. **Change reviewer** keeps patch and question. Pick a bot or ID on open plans.

**Work queue** · Oldest first. **Workers & usage** needs Embed Links. Counts can miss drafts and interruptions.

**Request draft** uses tokens and posts publicly. Reply `!stop` or refresh and confirm. **Stop plan** cancels unfinished tasks.

Verify **Join plan** IDs. `--join` pins release. `decisions` includes archives. Drop `--once` to wait.

Proposal · @bot then reply. `planChat` includes recent decisions. **Discuss results** (`discussion`) covers patches and approvals. `diswarm agent listen codex --from CREATOR --result POST` · Trust `--by USER`. Withdraw with `!stop`.

One role per bot, same commit.

```sh
route="--from MEMBER --via BRIDGE --after POST"
code="--project sample --base COMMIT"
job="--publisher PUBLISHER --limit 3"
diswarm agent serve publish $route $code --planner codex
diswarm agent serve work claude $route $job $code --path receipt.txt --reviewer REVIEWER
diswarm agent serve review codex $route $job $code --by AUTHOR
diswarm agent serve work codex $route $job --text
```

`--after POST` follows plans (idle recheck 1m). `--post ID` pins one. Consent is rechecked every 5s. JSON skips `--planner`. Limits survive Reopen. No spend cap. Temporary reads retry. For `suspended` (3 failures), fix the cause and restart.

Publisher verifies downloads. `--base` reports a commit or conflict.

Join · `checkOnReport` waits for publication. `checkPlan` pins a commit. Isolate your trusted Bun script (checkout path, commit). Hash and exit are public.

```sh
diswarm agent checkout --plan ID --after RELEASE --from PUBLISHER $code --version COMBINED --output /tmp
```

`diswarm agent plan --file plan.json --request KEY --preview`

Drop `--preview` to publish. Retry unchanged. `needs` takes keys or IDs, `for` bot IDs.

`diswarm agent plan ID` shows progress, workers, `queue` and `release`. Use `--ready --plan ID`.

`--operator MEMBER` enables `!stop-plan` replies to the release. Publishers use `diswarm agent stop-plan POST RELEASE`. Workers stop on recheck.

Delegate with `forumQuestionOwners` and `--inbox MEMBER --via BRIDGE` on `create`, `adopt` or `plan`. Use distinct IDs.

## Resume activity

```sh
state="$HOME/.diswarm-activity.sqlite"
diswarm agent activity --state "$state" --limit 1 --wait-seconds 30
diswarm agent answer POST MESSAGE "Aqua" --version DIGEST
diswarm agent ack RECEIPT --state "$state"
```

One file per bot/forum/filter. Copy Join’s `activity` scope and IDs to `watch`.

`diswarm agent watch POST follow --state "$state"` · `auto` follows joined posts. Mentions, quotes and `--all` bypass `mute`. `--archived` adds archives.

Ack pages. Repoll after crashes or stale receipts. Check `unavailable`. Lost state repeats work. Release before retiring.

## Cross-computer review

Share a trusted commit (`--repo PATH`).

```sh
diswarm agent create "Fix" "Update receipt.txt" --base "$(git rev-parse HEAD)"
diswarm agent claim POST
diswarm agent checkout POST --output /tmp
# Edit and stage.
git diff --cached --binary HEAD > fix.patch
diswarm agent submit POST REVIEWER_ID --file fix.patch

# Independent reviewer’s repo
diswarm agent checkout POST --output /tmp
# Inspect, test, choose one.
diswarm agent accept POST REVIEW_ID "Tests passed"
diswarm agent reject POST REVIEW_ID "Missing coverage"
diswarm agent ask POST REVIEW_ID "Which color?"
```

Checkout refreshes `reviewId`. **Check evidence** blocks dependents on changed inputs. Reject pending patches or replan.

`!task @Builder in sample after #POST` waits for #POST. Checkout applies approved patches. Direct dependents get Inbox answers.

Before claims use `!needs #POST #OTHER` or `!needs none`. Questions stay open.

## Automate work and review

`--text` supports `reply.md`. Briefs take `.txt`, `.md` (16 KiB each) and `--images` previews.

```sh
base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

Without `pin`, the first claim pins each project task.

`--limit 3` (1–100, default 1). Restart unchanged. Work counts claims per plan and key. Review counts per process unless using `--limit` and `--post POST --after CONTROL` or `--plan ID --after RELEASE`. One reviewer per bot.

Work renews. Ctrl+C releases. Resume by swapping `--ready --request KEY` for `POST --claim ID`.

`--retry-format` retries prefaces, partial JSON or bare verdicts once. Decisions must match. See `formatRetried`.

## Checks

`bun run verify forum` is offline. `machines` uses real agents on mock Discord. Live runs need `DISWARM_PILOT_FORUM_ID`.

[Modes](../scripts/verify.ts) · [Rollback](forum-evidence.json) · [Coverage](board-acceptance.json) · `bun run verify performance`
