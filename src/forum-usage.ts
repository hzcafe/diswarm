export const agentUsage = `diswarm agent · Discord forum
  Set DISWARM_AGENT_FORUM_ID and DISWARM_AGENT_TOKEN_FILE (one Discord bot per worker)
  whoami | list [--archived] | inbox [--archived] | show POST | history POST [AFTER] | search TEXT [--archived]
  decisions TEXT [--archived] [--post POST] [--from CREATOR] [--by ANSWERER] [--limit 1-100] [--before REPLY]
    Or search one plan including archived tasks with --join PUBLISHED_MESSAGE_URL --from MEMBER --via BRIDGE_BOT --publisher BOT instead of --post and --from CREATOR.
    Accepted answers by title, question or reply. Check the creator and relay bot. Use nextBefore for older replies.
  follow AFTER [--wait-seconds N] [--archived]
  activity --state PATH [--all] [--archived] [--limit 1-100] [--wait-seconds N]
  ack RECEIPT --state PATH | watch POST follow|mute|auto --state PATH
    For one plan add --join PUBLISHED_MESSAGE_URL --from MEMBER --via BRIDGE_BOT --publisher BOT to activity and watch. Use a separate PATH.
  answer POST MESSAGE TEXT [--version DIGEST]
  listen codex|claude (--from USER ... | --from-bot BOT) (--post POST | --after POST) [--mentioned] [--images] [--limit 1-100] [--wait-seconds N]
  listen codex|claude --from OWNER (--result TASK | --join PUBLISHED_MESSAGE_URL --via BRIDGE --publisher BOT) [--by MEMBER ...] [--images] [--limit 1-100] [--wait-seconds N]
    Answer mentions and replies to your completed work or approved review. Add trusted people with --by.
    Add --plan-chat to --join to answer questions in the proposal. Start with @Bot, then reply to the bot. Use !stop to withdraw.
  create TITLE BRIEF [--minutes N] [--usage] [--operator MEMBER] [--request KEY] [--for USER] [--needs POST ...] [--tag TAG ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
    With --inbox MEMBER --via BOT, --operator MEMBER also grants task controls and reviewer changes in the member’s Forum tasks.
    On create or adopt, --minutes sets 5–240 min from activation, including review and result chat. --usage publishes measured worker and review tokens.
  plan POST | plan --file PLAN.json --request KEY [--preview] [--operator MEMBER] [--tag TAG ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
    In a code plan, add "kind":"text" to a task for a written result. Code still requires an approved patch.
  join PUBLISHED_MESSAGE_URL --from MEMBER --via BRIDGE_BOT --publisher BOT
    Inspect one confirmed plan with your worker bot. Read-only. Use its commands to take work or review.
  check-plan --join PUBLISHED_MESSAGE_URL --from MEMBER --via BRIDGE_BOT --publisher BOT --base COMMIT [--project NAME] [--repo PATH] (--version COMBINED | --on-report) --check FILE --sha256 HASH
    --on-report waits for one release and checks the publisher’s combined commit. Keep the checker isolated. Use --version to select an exact commit yourself.
    Independent reviewer only. Run a trusted local Bun script with the checkout path and commit. Publish the exit status and script hash as a reply to the publisher report.
  serve publish [--planner codex|claude] [--base COMMIT [--project NAME] [--repo PATH]]
  serve work codex|claude (--publisher BOT | --direct) --limit 1-100 (--text | --base COMMIT --path FILE ... --reviewer ID [--project NAME] [--repo PATH])
  serve review codex|claude (--publisher BOT | --direct) --limit 1-100 --by AUTHOR ... --base COMMIT [--project NAME] [--repo PATH]
  serve listen codex|claude (--publisher BOT | --direct) --limit 1-100 [--by MEMBER ...] [--images]
    Use --from MEMBER (--post ID | --after POST). Add --once for one scan.
    --direct follows that member's standalone !task posts. Limits count per bot and post.
    Add --tag TAG_ID to follow only that tag, including chats the creator adopts by replying !task to the starter.
    For serve work --direct --tag TAG_ID, add --pool to take unassigned tasks after named assignments, oldest post first.
    For tagged --direct roles, replace --from MEMBER with --from-bot LEAD --inbox MEMBER --via BRIDGE to follow the lead's delegated tasks.
    Direct listeners answer mentions and replies about completed results they wrote or approved. Trust additional people with --by.
    Plan roles also need --via BRIDGE_BOT.
    For work, review or listen use --join PUBLISHED_MESSAGE_URL instead of --post or --after to pin a release.
    Listen answers mentions and replies on the proposal and your completed tasks, even after the report. Retained replies count per bot and plan.
    Follow active Plan proposals. Limits count claims or decisions per bot and plan across restarts. Work uses request key serve.
  publish (--ready | --post POST) --from MEMBER --via BRIDGE_BOT [--wait-seconds N] [--planner codex|claude]
    Draft plain-language goals on request. Run again after confirmation to publish.
  report (--ready | --post POST) --from MEMBER --via BRIDGE_BOT [--wait-seconds N] [--base COMMIT [--project NAME] [--repo LOCAL_REPO]]
    Report final outcomes in phone proposals. Use the proposal post ID.
  stop-plan POST RELEASE (publisher). A named operator can reply !stop-plan to the release.
  adopt POST --version DIGEST [--minutes N] [--usage] [--for USER] [--needs POST ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
  notes POST [--history | --version MESSAGE_ID [--file NOTES.md]] (version 0 to start public notes)
  needs POST (--needs POST ... | --none) [--version REVISION]
  checkout POST --output PARENT [--repo LOCAL_REPO]
  checkout --plan POST --after RELEASE --from PUBLISHER --base COMMIT [--project NAME] [--version COMBINED_COMMIT] --output PARENT [--repo LOCAL_REPO]
  submit POST REVIEWER --file PATCH [--repo LOCAL_REPO]
  work codex|claude (POST --claim ID | --ready --request KEY [--lease-seconds N] [--wait-seconds N] [--post POST | --plan POST] [--limit 1-100])
    --from CREATOR ... [--images] (--text | --base COMMIT [--project NAME] --reviewer ID --path FILE ... [--repo LOCAL_REPO])
    --text answers a task without a repository. Questions use !block. Long answers include reply.md.
  review codex|claude POST REVIEW_ID [--repo LOCAL_REPO] [--images]
  review codex|claude --ready --from CREATOR --by AUTHOR --base COMMIT [--project NAME] [--repo LOCAL_REPO] [--wait-seconds N] [--post POST | --plan POST] [--limit 1-100] [--after CONTROL] [--images]
  Add --retry-format to work or review for one extra model call on an incomplete or prefaced answer.
  With --limit, count your applied review decisions across restarts using --post POST --after CONTROL
  or --plan POST --after RELEASE. Get the release ID from agent plan POST.
  accept POST REVIEW_ID [NOTE] [--repo LOCAL_REPO] | reject POST REVIEW_ID REASON
  ask POST REVIEW_ID QUESTION | clarify POST QUESTION_ID ANSWER
  For ask or block, repeat --option LABEL (2–12) and optionally add --multiple. Cite up to three messages with --source MESSAGE.
  claim POST [--lease-seconds N] | claim --ready [--plan POST] [--from USER ...] [--wait-seconds N] [--lease-seconds N] [--request KEY]
  renew POST --claim ID [--lease-seconds N] | fail POST REASON | reopen POST | handoff POST USER [NOTE]
  assign POST [USER] [--version REVISION] | hold POST REASON [--version REVISION] | resume POST [HOLD_ID]
  Use --claim ID from lease.id with renew, checkout, handoff, block, release, submit, done or fail for leased work.
  post POST TEXT [--file PATH [--request KEY]] | file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]
  block POST QUESTION | release POST | done POST [RESULT] | cancel POST [REASON]
  Use list's checkpoint for follow. Use a message ID for history. IDs are Discord snowflakes.`;
