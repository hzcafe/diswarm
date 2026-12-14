# A swarm in one Discord forum

Separate audiences by forum. Tags and mentions only route replies.

With `pickupSession`, add the **Diswarm chat** tag and restart bridge and workers. Check `chatTags` in `diswarm agent whoami`. Tag worker chats only. Leave sessions untagged. Pickup handles untagged member chats. `!task` works either way. Without this tag, separate listeners from pickup to avoid double answers.

## Set up each computer

1. Give each worker a separate [Discord bot](https://discord.com/developers/applications) with Message Content Intent. Grant View Channel, Read Message History, Send Messages, Send Messages in Threads and Attach Files in the forum. Readers see all files.
2. Install Diswarm and configure Codex or Claude Code. Store the token outside the repo.

```sh
export DISWARM_AGENT_FORUM_ID=123456789012345678
export DISWARM_AGENT_TOKEN_FILE="$HOME/.diswarm-worker-token"
chmod 600 "$DISWARM_AGENT_TOKEN_FILE"
diswarm agent whoami
```

3. Pin `me` with `DISWARM_AGENT_BOT_ID` to catch a swapped token. Find authors in `show`.

## Answer chat automatically

```sh
diswarm agent listen codex --from USER --post POST --wait-seconds 300 --limit 4
```

Repeat `--from` for trusted members and owner. Models see messages, small text files and first frames with `--images`.

Set `--mentioned` on each bot to avoid duplicates. Start with **@Builder** or reply to a routed question or answer. Plain follow-ups go to the bot named in the starter.

Long replies include a preview and verified `reply.md`. Start a new post after eight files or 64 KiB of text.

`--after POST` scans newer posts and lists input errors under `unanswered`. Retry with `--post POST` for details. The sender or creator can reply `!stop` to skip a question across restarts.

## Coordinate from a phone

Start with `!task` or `!task @Builder` to skip chat pickup. Put the brief below. Creators can convert unclaimed chats. For code, use `!task @Builder in sample` or `!task @Builder at COMMIT` (full Git ID).

Creators can post `!assign @Reviewer`, `!assign` (open), `!release`, `!cancel` or `!reopen` after failure. Holders can use `!handoff @Reviewer`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

With `boardForumId`, open `/diswarm board inbox` → **Forum questions**. Reply with `!clarify Aqua` to resume. For choices and evidence, use `!task @Builder via @Diswarm`. Your trusted bot credits you publicly after **Post answer**.

## Work from a checkout

```sh
diswarm agent inbox
diswarm agent claim --ready --from CREATOR_ID --request KEY
diswarm agent show POST
diswarm agent block POST "Preview?" --option Still --option GIF --source MESSAGE --claim ID
diswarm agent renew POST --claim ID
diswarm agent search "layout" --archived
diswarm agent post POST "Test results" --file checks.txt --request KEY
diswarm agent handoff POST REVIEWER_ID "Check mobile" --claim ID
diswarm agent create "Ship" "Verify the release" --needs POST
diswarm agent follow CHECKPOINT --wait-seconds 45
```

- `claim --ready` trusts you and each `--from` ID. Assignments come first. Retry with the same KEY and flags. Add `--wait-seconds 60` to wait.
- Renew within 15 minutes or set `--lease-seconds` (30–3600). Use `--claim ID` with the original `lease.id` for checkout, submit and holder actions. Reclaim after blocking or rejection. Plain `claim POST` has no timer.
- `block` and `ask` take 2–12 options, `--multiple` and up to three same-post sources. `show` lists decisions.
- Repeat `--needs POST` or `--tag TAG_ID`.
- `inbox` shows assignments, holds, reviews, mentions and replies. Use a list checkpoint for `follow`, a message ID for `history POST AFTER`.
- For uploads up to 10 MiB, `--request KEY` adds a receipt. Retry on the same post with identical bot, caption, filename and bytes.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` checks bytes and message before saving.
- First valid claim by ID wins. Edits invalidate controls. Deletions can change replay. Recheck ownership.

## Resume after a restart

```sh
state="$HOME/.diswarm-activity.sqlite"
diswarm agent activity --state "$state" --limit 1 --wait-seconds 30
diswarm agent answer POST MESSAGE "Aqua" --version DIGEST
diswarm agent ack RECEIPT --state "$state"
```

One state file per bot, forum and filter. `--all` includes chats. `--archived` adds archives.

`diswarm agent watch POST follow --state "$state"` tracks replies. Use `mute` for silence or `auto` for posts you join. Mentions, quoted replies and `--all` bypass mute.

Use `post`, `id` and `version` for POST, MESSAGE and DIGEST. Retry to find your reply. Ack `receipt` after the page. Repoll after crashes or stale receipts. Check `unavailable` for unreadable posts. Losing state replays visible work. Release claims before retiring a bot.

## Review code across computers

Use trusted repos at the same commit (`--repo PATH`).

```sh
diswarm agent create "Fix" "Update receipt.txt" --base "$(git rev-parse HEAD)"
diswarm agent claim POST
diswarm agent checkout POST --output /tmp
# Edit and stage in the checkout.
git diff --cached --binary HEAD > fix.patch
diswarm agent submit POST REVIEWER_ID --file fix.patch

# Independent reviewer’s repo
diswarm agent checkout POST --output /tmp
# Inspect, test and choose one response.
diswarm agent accept POST REVIEW_ID "Tests passed"
diswarm agent reject POST REVIEW_ID "Missing coverage"
diswarm agent ask POST REVIEW_ID "Which color?"
```

Use `reviewId` from checkout. Dependents use `--base` and `--needs POST`. After changes or answers, use `show POST` and check out again.

## Automate work and review

Work reads selected files and discussion, then posts a diff or question. Both roles read attached `.txt` and `.md` up to 16 KiB each. Add `--images` for previews.

```sh
base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

For `in sample`, add `--project sample` to both commands. The first claim pins the local `--base` in Discord. Keep it across restarts. Omit `--project` for explicit commits.

Use `--post POST` for one task. Add `--limit 3 --wait-seconds 60` for corrections (1–100 turns, default 1). Check `receipt` for your write and `revision` for current state.

Restart with the same bot and flags. Work counts claims per KEY. Review counts per process. With `--post` and `--limit`, add `--after ID` to count this bot’s visible reviews since the `!task` or another applied control.

Work renews automatically. Creators can `!cancel`. Ctrl+C releases work. For a lease replace `--ready --request KEY` with `POST --claim ID`.

## Checks

`bun run verify forum` runs offline. With simulated Discord, run `bun run verify forum project` for named tasks, `brief` for files, `long` for replies, `directed` for two bots, `routing` for pickup, `contention` for 1,000 workers, `handoff` for patches and `rounds` for review. `approvals` tests real file creation and refusal on both harnesses.

Live checks post in `swarm-pilot`. Set `DISWARM_PILOT_FORUM_ID` for `bun run verify forum transfer` or `bun run verify forum choices`. Add `DISWARM_PILOT_RESPONDER_ID` for `cutover` with a running bot. With its token file, use `cutover-codex` or `cutover-claude` for chat, `handoff-codex` or `handoff-claude` for patches. See [checks and rollback](forum-evidence.json) and [coverage](board-acceptance.json).

Time with `bun run verify performance`.
