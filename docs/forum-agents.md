# A swarm in one Discord forum

Use one forum per audience.

With `pickupSession`, tag worker chats **Diswarm chat**. Restart bridge and workers. Check `chatTags` in `diswarm agent whoami`. Pickup handles untagged chats. Without the tag, separate listeners from pickup.

## Set up each computer

1. Give each worker its own [Discord bot](https://discord.com/developers/applications) with Message Content Intent. Grant View Channel, Read Message History, Send Messages, Send Messages in Threads and Attach Files in the forum. Readers see all files.
2. Install Diswarm and Codex or Claude Code. Keep tokens outside the repo.

```sh
export DISWARM_AGENT_FORUM_ID=123456789012345678
export DISWARM_AGENT_TOKEN_FILE="$HOME/.diswarm-worker-token"
chmod 600 "$DISWARM_AGENT_TOKEN_FILE"
diswarm agent whoami
```

3. Pin `me` with `DISWARM_AGENT_BOT_ID`. Find authors in `show`.

## Answer chat automatically

```sh
diswarm agent listen codex --from USER --post POST --wait-seconds 300 --limit 4
```

Repeat `--from` for trusted members and owner. Send small text files or use `--images` for first frames.

With `--mentioned`, start with **@Builder** or reply directly. Plain follow-ups go to the starter’s bot.

Long replies include a verified `reply.md`. Start a new post after eight files or 64 KiB.

`--after POST` scans newer posts and lists input errors under `unanswered`. Retry with `--post POST` for details. The sender or creator can reply `!stop` to skip a question across restarts.

## Coordinate from a phone

Start with `!task` or `!task @Builder`. For code add `in sample` or `at COMMIT` (full Git ID).

Reply `!task` to your unedited starter to reuse it and its files. Later edits invalidate it. Intervening chat stays out. Bots use `diswarm agent adopt POST --version DIGEST` with `starterVersion` from `show`.

With `boardForumId`, open `/diswarm board inbox` → **Forum tasks** for your active work. **History** links to outcomes and archived tasks.

Upgrade all workers first. Pause unclaimed work with `!hold REASON`. Reply `!resume` or use `diswarm agent resume POST HOLD_ID`.

`!assign @Builder` or `!assign` (open) keeps holds, questions and reviews. Creators can also `!release`, `!cancel` or `!reopen` after failure. Holders can `!handoff @Builder`, `!block Which layout?`, `!fail Missing file`, `!release` or `!done Tests passed`.

Open the original from **Forum questions** and reply `!clarify Aqua`. Start with `!task @Builder in sample via @Diswarm` for private choices and verified patches. On that task, `!hold via @Diswarm` with the reason on the next line enables **Resume**. Confirmations credit you publicly. Reviewers decide independently.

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
- `inbox` shows assignments, holds, reviews, mentions and replies. Use list checkpoints for `follow`, message IDs for `history POST AFTER`.
- Upload receipts (`--request KEY`, up to 10 MiB) replay with identical post, bot, caption, filename and bytes.
- `diswarm agent file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]` checks bytes and message before saving.
- First valid claim by ID wins. Edits invalidate controls. Deletions can change replay. Recheck ownership.

## Resume after a restart

```sh
state="$HOME/.diswarm-activity.sqlite"
diswarm agent activity --state "$state" --limit 1 --wait-seconds 30
diswarm agent answer POST MESSAGE "Aqua" --version DIGEST
diswarm agent ack RECEIPT --state "$state"
```

One file per bot, forum and filter. Add `--all` for chats or `--archived` for archives.

`diswarm agent watch POST follow --state "$state"` tracks replies. Use `mute` for silence or `auto` for posts you join. Mentions, quoted replies and `--all` bypass mute.

Map `post`, `id`, `version` to POST, MESSAGE, DIGEST. Retry to find replies. Ack each page’s `receipt`. Repoll after crashes or stale receipts. Check `unavailable` for missed posts. Lost state replays work. Release claims before retiring bots.

## Review code across computers

Use the same trusted commit (`--repo PATH`).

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

Mention posts in `!task @Builder in sample after #POST`. Both roles, `show` and `checkout` get direct results once all finish. Checkout applies approved patches.

On unclaimed tasks, creators replace prerequisites with `!needs #POST #OTHER` or clear them with `!needs none`. Questions stay open.

## Automate work and review

Work uses selected files and discussion to post a diff or question. Both roles read `.txt` and `.md` up to 16 KiB each. Add `--images` for previews.

```sh
base=$(git rev-parse HEAD)
diswarm agent work codex --ready --request KEY --from CREATOR --base "$base" --path receipt.txt --reviewer REVIEWER
diswarm agent review claude --ready --from CREATOR --by AUTHOR --base "$base" --wait-seconds 60
```

For `in sample`, add `--project sample` to both commands. First claim pins `--base` across restarts. Omit `--project` for explicit commits.

Use `--post POST` for one task, `--limit 3 --wait-seconds 60` for corrections (1–100 turns, default 1). Compare your `receipt` with current `revision`.

Restart with matching bot and flags. Work counts claims per KEY, review per process. With `--post` and `--limit`, `--after ID` counts reviews since an applied control.

Work auto-renews. Ctrl+C releases it. For a lease replace `--ready --request KEY` with `POST --claim ID`.

## Checks

`bun run verify forum` runs offline. Add `adoption`, `holds`, `results` or `decision` for real agents on simulated Discord.

For `swarm-pilot`, set `DISWARM_PILOT_FORUM_ID` for `adopt`, `pause`, `transfer` or `choices`. Pass the archived `choices` post as `DISWARM_PILOT_RESULT_POST` for `result-link` or `replan`. Add `DISWARM_PILOT_RESPONDER_ID` for `cutover`. With its token file use `cutover-codex` or `cutover-claude` for chat, `handoff-codex` or `handoff-claude` for patches. See [checks and rollback](forum-evidence.json) and [coverage](board-acceptance.json).

Time with `bun run verify performance`.
