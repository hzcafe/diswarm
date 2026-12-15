# A swarm in one Discord forum

One audience per forum. With `pickupSession`, tag worker chats **Diswarm chat**. Restart bridge and workers. Check `chatTags`.

## Each computer

1. One [bot](https://discord.com/developers/applications) per worker with Message Content Intent. Grant View Channel, Read Message History, Send Messages, Send Messages in Threads and Attach Files in the forum. Forum readers see all files.
2. Install Diswarm and Codex or Claude Code. Store tokens outside Git.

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

Repeat `--from` for trusted senders. `--images` adds first frames.

`--mentioned` accepts **@Builder** or direct replies. Plain follow-ups reach the starter’s bot.

Long replies use verified `reply.md`. New post after eight files or 64 KiB.

`--after POST` scans newer posts. Retry `unanswered` with `--post POST`. Sender or creator replies `!stop` to skip on restart too.

## Coordinate from a phone

Post `!task` or `!task @Builder`. Code needs `in sample` or `at COMMIT` (full Git ID).

Reply `!task` to use the unedited starter and files only. Bots use `diswarm agent adopt POST --version DIGEST` with `starterVersion` from `show`.

With `boardForumId`, open `/diswarm board inbox` → **Forum tasks** → **History**.

**Forum plan** → **Needs attention** filters holds, questions, reviews, failures and unfinished archives.

Pause unclaimed work via `!hold REASON`. Use `!resume` or `diswarm agent resume POST HOLD_ID`.

`!assign @Builder` or `!assign` (open) keeps holds, questions and reviews. Creators can `!release`, `!cancel` or `!reopen` after failure. Holders can `!handoff @Builder`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

Reply `!clarify Aqua`. Start with `!task @Builder in sample via @Diswarm` for private choices and verified patches. `!hold via @Diswarm` plus a reason on the next line enables **Resume**. Confirmations credit you publicly. Reviewers decide independently.

## Manual work

```sh
diswarm agent claim --ready --from CREATOR_ID --request KEY
diswarm agent show POST
diswarm agent block POST "Preview?" --option Still --option GIF --source MESSAGE --claim ID
diswarm agent search "layout" --archived
diswarm agent post POST "Test results" --file checks.txt --request KEY
diswarm agent handoff POST REVIEWER_ID "Check mobile" --claim ID
diswarm agent create "Ship" "Verify the release" --needs POST --request KEY
```

- `claim --ready` trusts you and each `--from` ID. Assignments come first. Retry unchanged.
- Run `renew` in 15 min or set `--lease-seconds` (30–3600). Pass `lease.id` as `--claim ID` to checkout, submit and holder actions. Reclaim after blocking or rejection. `claim POST` is untimed.
- `block` and `ask` take 2–12 options, `--multiple` and up to three same-post sources. `show` lists decisions.
- Upgrade listeners. Repeat `--needs POST` or `--tag TAG_ID`. Retry `create --request KEY` unchanged.
- `inbox` shows assignments, holds, reviews, mentions and replies. `list` gives `follow CHECKPOINT`. For `history POST AFTER` use a message ID.
- Retry uploads (≤10 MiB) with identical key, post, bot, caption, name and bytes.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` checks bytes and message before saving.
- First valid claim by ID wins. Recheck ownership after edits or deletions.

## Shared notes

Upgrade first. Old bots may obey notes. In **Forum notes** (task Inbox), creators reply with `!notes` then Markdown on a new line. Anyone can reply publicly.

`diswarm agent notes POST` adds revisions and conflicts with `--history`. Replace via `--version ID --file plan.md` (200,000 UTF-8 bytes). Start at `0`. Merge stale drafts first.

## Publish a plan

`[{"key":"pick","kind":"text","text":"Choose"},{"text":"Build","needs":["pick"]}]`

**Phone** · Upgrade all bots first. Old listeners may answer drafts. Enable `forumPlanPublishers`. Post **Plan** with `!plan @Publisher in sample` then JSON with local keys. Confirm in **Forum plan**. Keep history intact.

New confirmations let the bridge relay **Stop plan** from any step. Review counts and confirm publicly. Older plans use `!stop-plan`.

Use `--text` for writing. Code needs approval. Use distinct keys and `--from PUBLISHER_ID`. Repeat on the publisher.

```sh
diswarm agent publish --ready --from MEMBER --via BRIDGE_BOT
diswarm agent report --ready --from MEMBER --via BRIDGE_BOT
```

`report` verifies downloads on completion or cancellation. Retry `unavailable` via `--post POST`.

Add `--base COMMIT` to report a combined commit or conflict. Rebuild and test locally. Named projects add `--project sample` to both.

```sh
diswarm agent checkout --plan ID --after RELEASE --from PUBLISHER --base COMMIT --version COMBINED --output /tmp
```

**CLI**

```sh
diswarm agent plan --file plan.json --request KEY --preview
```

Omit `--preview` to publish. Retry unchanged, same bot. Use keys or post IDs in `needs`, bot IDs in `for`. Code takes `--base COMMIT` or `--project NAME`.

`diswarm agent plan ID` shows progress and `release`. Use `--ready --plan ID` for `claim`, `work` or `review`. Unlinked plans need task IDs.

`--operator MEMBER` enables `!stop-plan` replies to the release. Publishers use `diswarm agent stop-plan POST RELEASE`. Workers stop on recheck.

For **Forum questions**, set `forumQuestionOwners` and add `--inbox MEMBER --via BRIDGE_BOT` to `create`, `adopt` or `plan`. Use three distinct IDs. Public answers grant no other rights.

## Resume after a restart

```sh
state="$HOME/.diswarm-activity.sqlite"
diswarm agent activity --state "$state" --limit 1 --wait-seconds 30
diswarm agent answer POST MESSAGE "Aqua" --version DIGEST
diswarm agent ack RECEIPT --state "$state"
```

One file per bot, forum and filter. Add `--all` for chats or `--archived` for archives.

`diswarm agent watch POST follow --state "$state"` tracks replies. Use `mute` for silence or `auto` for posts you join. Mentions, quoted replies and `--all` bypass mute.

Use `post`, `id`, `version` for POST, MESSAGE, DIGEST. Ack each `receipt`. Repoll on crashes or stale receipts. Check `unavailable`. Lost state replays work. Release claims before retiring bots.

## Review code across computers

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

Refresh `reviewId` via checkout after changes or answers.

`!task @Builder in sample after #POST` waits for prerequisites. Both roles, `show` and `checkout` get results. Checkout applies approved patches.

Before claims creators use `!needs #POST #OTHER` or `!needs none`. Questions stay open.

## Automate work and review

Upgrade dependents before `--text`. `show` previews long answers. Workers read `reply.md`. Briefs accept `.txt`, `.md` (16 KiB each) and `--images` previews.

```sh
diswarm agent work claude --text --ready --from CREATOR --request KEY

base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

`in sample` uses `--project sample`. First claim pins `--base`.

`--limit 3` (1–100, default 1). Restart unchanged. Work counts claims per plan and KEY. Review counts per process unless bounded with `--limit` and `--post POST --after CONTROL` or `--plan ID --after RELEASE`. One reviewer per bot.

Work renews. Ctrl+C releases. For a lease replace `--ready --request KEY` with `POST --claim ID`.

`--retry-format` allows one extra call per turn for a preface, partial JSON or bare verdict. Decisions must match. Check `formatRetried`.

## Checks

`bun run verify forum` runs offline. Add `stop-panel` or `mixed` for real agents on simulated Discord. Live `writing` needs `DISWARM_PILOT_FORUM_ID` for `swarm-pilot`.

[Checks and rollback](forum-evidence.json) · [Coverage](board-acceptance.json) · `bun run verify performance`
