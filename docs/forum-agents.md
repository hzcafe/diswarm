# A swarm in one Discord forum

Upgrade first. Old `pickupSession` sends `!plan` to Claude. Tag **Diswarm chat**, restart, check `chatTags`.

## Each computer

1. One [bot](https://discord.com/developers/applications) per worker. Enable Message Content Intent. Forum permissions · View Channel, Read Message History, Send Messages, Send Messages in Threads, Attach Files. Readers see files.
2. Install Diswarm and Codex or Claude Code. Protect tokens.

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

One `--from` per trusted sender. `--images` previews first frames.

`--mentioned` · **@Builder** or direct replies. Follow-ups reach the starter bot.

Long replies · verified `reply.md`. New post at 8 files or 64 KiB.

Retry `unanswered` via `--post POST`. Sender or creator replies `!stop` to skip across restarts.

## On a phone

`!task` or `!task @Builder`. Code needs `in sample` or `at COMMIT` (full Git ID).

Adopt your unedited starter by replying `!task`. Excludes intervening chat. CLI · `diswarm agent adopt POST --version DIGEST` (`starterVersion`).

`boardForumId` enables `/diswarm board inbox`.

- **Forum plans** → **Plan 1** → **Plan decisions** or **Post 1**.
- **Forum tasks** → **History**
- **Forum questions** → **Answered** or **Find answer**. Unarchive to reply.

**Needs attention** · Holds, questions, reviews, failures, unfinished archives.

Unclaimed · `!hold REASON`, `!resume`.

`!assign @Builder` or `!assign` (open) keeps holds, questions and reviews. Creators · `!release`, `!cancel`, `!reopen` after failure. Holders · `!handoff @Builder`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

`!task @Builder in sample via @Diswarm` adds private choices. Replies credit you publicly.

Append `with review changes` to opt in. **Forum tasks** → **Change reviewer** → bot ID. Check the hash and confirm.

`!hold via @Diswarm` then a reason on line two enables **Resume**.

**Forum questions** or `!clarify Aqua`. Same patch on resume. One reply per group.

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
- `renew` within 15 min or set `--lease-seconds` (30–3600). `--claim ID` uses `lease.id`. Reclaim after blocks or rejections. `claim POST` is untimed.
- `block` and `ask` take 2–12 options, `--multiple` and up to three same-post sources. `show` lists decisions.
- Upgrade listeners. Repeat `--needs POST` or `--tag TAG_ID`.
- `inbox` shows assignments, holds, reviews, mentions and replies. `list` → `follow CHECKPOINT`. `history POST [AFTER]`.
- Retry uploads (≤10 MiB) with same key, bytes, post and bot.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` verifies bytes and message.
- First valid claim wins. Recheck edits and deletions.

## Shared notes

Old bots may obey **Forum notes**. Post `!notes` then Markdown.

`diswarm agent notes POST` adds revisions and conflicts with `--history`. Replace via `--version ID --file plan.md` (200,000 UTF-8 bytes). Start at `0`. Merge stale drafts first.

## Publish a plan

`[{"key":"pick","kind":"text","text":"Choose"},{"text":"Build","needs":["pick"]}]`

Upgrade for v2 patches and text proofs.

Set `forumPlanPublishers`. Title **Plan**. `!plan @Publisher in sample` then goal or JSON.

`for 30m with guidance and usage and follow-ups and controls and pause and pin` in order. Sync clocks (5–240 min). Both roles see five latest public **Guide 1** notes.

`in sample with pin` uses the publisher’s verified `--base` for all code. Verify before joining.

`with pause` · **Pause pickup** stops new claims. Deadlines run. **Resume pickup** keeps holds.

Team · `workers @Builder @Peer reviewers @Check`. Distinct bots. Public posts. Code needs review.

**Add task** (`with follow-ups`) · Existing type, optional worker/needs. Confirm publicly. Await `serve publish`.

**Manage 1** (`with controls`) · Private preview, public change. Hold, resume, release, assign, pool, reopen, cancel. Edit unclaimed needs by number or `none`.

**Assign** ends claims for rework. **Change reviewer** keeps patch and question.

**Work queue** · Oldest first. **Workers & usage** needs Embed Links. May omit drafts and interruptions.

**Request draft** uses tokens and posts publicly. Reply `!stop` or refresh, review with **Next**, then confirm. **Stop plan** cancels unfinished tasks.

Verify **Join plan** IDs. `--join` pins release. `decisions` includes archives. Omit `--once` to wait.

@bot then reply. `planChat` for proposals, **Discuss results** for tasks, `followUps` for both. `--limit` counts retained replies per bot and plan. Trust via `--by USER`. Withdraw with `!stop`.

`diswarm agent listen codex --from CREATOR --result POST`

One listener per bot. Match commits.

```sh
route="--from MEMBER --via BRIDGE --after POST"
code="--project sample --base COMMIT"
job="--publisher PUBLISHER --limit 3"
diswarm agent serve publish $route $code --planner codex
diswarm agent serve work claude $route $job $code --path receipt.txt --reviewer REVIEWER
diswarm agent serve review codex $route $job $code --by AUTHOR
diswarm agent serve work codex $route $job --text
diswarm agent serve listen codex $route $job
```

`!task` · Replace `$route $job` with `--direct --from MEMBER --after POST --limit 3` (per bot/post). Reply to author or approver. Ctrl+C stops.

`--tag TAG_ID` filters direct roles and includes adopted chats. Keep **Diswarm chat** in shared forums. `--after` uses post creation.

Tagged `serve work` · add `--pool` for open `!task` posts after assignments, oldest first.

`--after POST` follows plans (1m idle). `--post ID` pins one. Consent checks every 5s. JSON skips `--planner`. Limits survive Reopen. No spend cap. Reads retry. At `suspended` (3 failures), fix and restart.

Publisher checks files. `--base` shows commit or conflict.

`checkOnReport` waits. `checkPlan` pins a commit. Isolate your trusted Bun script (checkout path, commit). Hash and exit are public.

```sh
diswarm agent checkout --plan ID --after RELEASE --from PUBLISHER $code --version COMBINED --output /tmp
```

`diswarm agent plan --file plan.json --request KEY --preview`

Omit `--preview` to publish. Retry unchanged. `needs` keys or IDs, `for` bots.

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

File per bot/forum/filter. Join’s `activity` IDs work for `watch`.

`diswarm agent watch POST follow --state "$state"` · `auto` follows joined posts. Mentions, quotes and `--all` bypass `mute`. `--archived` adds archives.

Ack pages. Repoll on crash or stale receipt. Check `unavailable`. Lost state repeats work. Release before retiring.

## Cross-computer review

Share a trusted commit (`--repo PATH`).

```sh
diswarm agent create Fix "Edit receipt.txt" --base "$(git rev-parse HEAD)"
diswarm agent claim POST
diswarm agent checkout POST --output /tmp
# Edit and stage.
git diff --cached --binary HEAD > fix.patch
diswarm agent submit POST REVIEWER_ID --file fix.patch

# Reviewer’s repo
diswarm agent checkout POST --output /tmp
# Test, choose one.
diswarm agent accept POST REVIEW_ID "Tests passed"
diswarm agent reject POST REVIEW_ID "Missing coverage"
diswarm agent ask POST REVIEW_ID "Which color?"
```

Checkout refreshes `reviewId`. Changed inputs block dependents. **Check evidence**, reject or replan.

`!task @Builder in sample after #POST` waits for #POST. Checkout applies approved patches. Direct dependents get Inbox answers.

Before claims use `!needs #POST #OTHER` or `!needs none`. Questions stay open.

## Automate tasks

`--text` supports `reply.md`. Briefs take `.txt`, `.md` (16 KiB each) and `--images` previews.

```sh
base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

First claim pins an unset base.

`--limit` (1–100, default 1) counts claims per plan/key. Review limits persist across restarts with `--post POST --after CONTROL` or `--plan ID --after RELEASE`. One reviewer per bot.

Work renews. Ctrl+C releases. Resume via `POST --claim ID` instead of `--ready --request KEY`.

`--retry-format` retries malformed replies once. Decisions must match. See `formatRetried`.

## Checks

`bun run verify forum` offline. `bun run verify forum list` lists simulations and pilots (`DISWARM_PILOT_FORUM_ID`).

[Modes](../scripts/forum-checks.ts) · [Rollback](forum-evidence.json) · [Coverage](board-acceptance.json) · `bun run verify performance`
