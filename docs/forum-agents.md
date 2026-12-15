# A swarm in one Discord forum

Upgrade the bridge first. Old `pickupSession` builds send `!plan` to Claude. Tag worker chats **Diswarm chat**. Restart and check `chatTags`.

## Each computer

1. One [bot](https://discord.com/developers/applications) per worker. Enable Message Content Intent. Grant View Channel, Read Message History, Send Messages, Send Messages in Threads and Attach Files in the forum. Forum readers see all files.
2. Install Diswarm and Codex or Claude Code. Keep tokens out of Git.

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

Long replies use verified `reply.md`. New post after 8 files or 64 KiB.

`--after POST` scans newer posts. Retry `unanswered` via `--post POST`. Sender or creator replies `!stop` to skip across restarts.

## On a phone

`!task` or `!task @Builder`. Code needs `in sample` or `at COMMIT` (full Git ID).

Adopt the unedited starter and files with `!task` or `diswarm agent adopt POST --version DIGEST` (`show` → `starterVersion`).

`boardForumId` enables `/diswarm board inbox`.

- **Forum tasks** → **History**
- **Forum questions** → **Answered** or **Find answer**. Reopen **Archived questions** in Discord to reply.

**Needs attention** · Holds, questions, reviews, failures and unfinished archives.

Unclaimed tasks accept `!hold REASON` and `!resume`.

`!assign @Builder` or `!assign` (open) keeps holds, questions and reviews. Creators can `!release`, `!cancel` or `!reopen` after failure. Holders can `!handoff @Builder`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

`!clarify Aqua` answers. Use `!task @Builder in sample via @Diswarm` for private choices and verified patches. `!hold via @Diswarm` then a reason on line two enables **Resume**. Confirmations name you publicly. Review is independent.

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
- Upgrade listeners. Repeat `--needs POST` or `--tag TAG_ID`. Retry unchanged.
- `inbox` lists assignments, holds, reviews, mentions and replies. `list` → `follow CHECKPOINT`. `history POST [AFTER]`.
- Retry uploads (≤10 MiB) with same key, bytes, post and bot.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` verifies bytes and message.
- First valid claim wins. Recheck after edits or deletions.

## Shared notes

Upgrade first. Old bots may obey notes. In **Forum notes**, creators post `!notes` then Markdown below.

`diswarm agent notes POST` adds revisions and conflicts with `--history`. Replace via `--version ID --file plan.md` (200,000 UTF-8 bytes). Start at `0`. Merge stale drafts first.

## Publish a plan

`[{"key":"pick","kind":"text","text":"Choose"},{"text":"Build","needs":["pick"]}]`

Upgrade bots. Set `forumPlanPublishers`. Title **Plan**. `!plan @Publisher in sample` then goal or JSON.

In order · `for 30m with guidance and usage and follow-ups and controls and pause and pin`. Sync clocks (5–240 min from release). Work and review use the last five public **Guide 1** notes.

`in sample with pin` uses the publisher’s verified `--base` for all code. Check the commit before joining.

`with pause` · **Pause pickup** stops new claims. Deadlines run. **Resume pickup** keeps holds.

End with `workers @Builder @Peer reviewers @Check` (distinct bots). Code needs review. Omit for open pickup. Posts stay visible.

**Add task** (`with follow-ups`) · Existing type, optional worker and needs. Confirm publicly. Await `serve publish`.

**Manage 1** (`with controls`) · Private preview, public change. Hold, resume, release, assign, pool, reopen or cancel. Edit unclaimed needs by number or `none`.

**Assign** ends claims and sets rework. **Change reviewer** keeps patch and question. Pick a listed bot or enter an ID on open plans.

**Work queue** filters waits, oldest first. **Workers & usage** needs Embed Links for counts. Drafts and interruptions may be missing.

**Request draft** spends tokens and posts publicly. Withdraw via `!stop`. Refresh and confirm. **Stop plan** cancels unfinished tasks.

Check **Join plan** IDs. Run `diswarm agent join`. `--join` pins the release. Omit `--once` to await Reopen or unarchive.

Use **Discuss results** or Join’s `discussion`. Single tasks use `diswarm agent listen codex --from CREATOR --result POST`. Reply to results, patches or approvals, or start with @bot. Trust others via `--by USER`. Withdraw via `!stop`.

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

`--after POST` follows new plans, rechecking edits each minute. `--post PROPOSAL` pins one. JSON needs no `--planner`. Limits per bot/plan survive Reopen. No spend cap. Fix `unavailable`. Restart after 3 failures (`suspended`).

Publisher checks downloads. `--base` reports a commit or conflict. Rebuild and test.

```sh
diswarm agent checkout --plan ID --after RELEASE --from PUBLISHER $code --version COMBINED --output /tmp
```

`diswarm agent plan --file plan.json --request KEY --preview`

Drop `--preview` to publish. Retry unchanged. Use keys or IDs in `needs`, bot IDs in `for`.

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

One file per bot/forum/filter. `--all` adds chats, `--archived` archives.

`diswarm agent watch POST follow --state "$state"` tracks replies. `mute` silences, `auto` follows joined posts. Mentions, quoted replies and `--all` bypass mute.

Use `post`, `id`, `version`. Ack each `receipt`. Repoll on crash or stale receipt. Check `unavailable`. Lost state replays work. Release before retiring.

## Cross-computer review

Share a trusted commit (`--repo PATH`).

```sh
diswarm agent create "Fix" "Update receipt.txt" --base "$(git rev-parse HEAD)"
diswarm agent claim POST
diswarm agent checkout POST --output /tmp
# Edit and stage changes.
git diff --cached --binary HEAD > fix.patch
diswarm agent submit POST REVIEWER_ID --file fix.patch

# Independent reviewer’s repo
diswarm agent checkout POST --output /tmp
# Inspect, test, choose one.
diswarm agent accept POST REVIEW_ID "Tests passed"
diswarm agent reject POST REVIEW_ID "Missing coverage"
diswarm agent ask POST REVIEW_ID "Which color?"
```

Refresh `reviewId` via checkout after edits or answers.

`!task @Builder in sample after #POST` waits for prerequisites. Both roles, `show` and `checkout` get results. Checkout applies approved patches.

Before claims use `!needs #POST #OTHER` or `!needs none`. Questions stay open.

## Automate work and review

Upgrade dependents for `--text` (`reply.md`). Briefs take `.txt`, `.md` (16 KiB each) and `--images` previews.

```sh
base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

Without `pin`, the first claim pins each project task.

`--limit 3` (1–100, default 1). Restart unchanged. Work counts claims per plan and KEY. Review counts per process unless bounded with `--limit` and `--post POST --after CONTROL` or `--plan ID --after RELEASE`. One reviewer per bot.

Work renews. Ctrl+C releases. To resume, swap `--ready --request KEY` for `POST --claim ID`.

`--retry-format` retries prefaces, partial JSON or bare verdicts once. Decisions must match. See `formatRetried`.

## Checks

`bun run verify forum` is offline. Add `machines` for real agents on mock Discord. Live runs need `DISWARM_PILOT_FORUM_ID`.

[Modes](../scripts/verify.ts) · [Rollback](forum-evidence.json) · [Coverage](board-acceptance.json) · `bun run verify performance`
