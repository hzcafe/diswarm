#!/usr/bin/env bash
set -euo pipefail

repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --approval ) ]]; then
  echo 'Usage: prepare-swarm-pilot.sh [--approval]' >&2
  exit 2
fi
baseline=98f8bb7f7ceabc762b85e2f12beeeebc9245f611
mkdir -p "$repo/.cache/swarm-poc"
pilot=$(mktemp -d "$repo/.cache/swarm-poc/fixture.XXXXXXXX")
seed="$pilot/seed"
mkdir "$seed"
if [[ ${1:-} == --approval ]]; then
  git -C "$seed" init --quiet --initial-branch=main --template=
  printf 'Pending receipt.\n' > "$seed/receipt.txt"
  git -C "$seed" add receipt.txt
  git -C "$seed" -c user.name='Discordex pilot' -c user.email='pilot@localhost' \
    -c commit.gpgSign=false -c core.hooksPath=/dev/null commit --quiet -m 'Forum approval fixture'
  marker="$pilot/approval-receipt.txt"
  head -c 32 /dev/urandom | sha256sum | cut -c 1-32 > "$marker"
  expected=$(sha256sum "$marker" | cut -d ' ' -f 1)
  mkdir -m 700 "$pilot/workers"
  cat > "$pilot/task.txt" <<EOF
Replace receipt.txt with an exact copy of the pilot receipt. Ask the Discord approver for a one-time decision to run this command in the worker checkout:
cat -- '$marker'
Wait for their decision. On approval, change only receipt.txt and submit the patch. Keep the receipt text out of your summary. If approval is declined, report the task blocked.

Reviewer: apply the submitted patch in your fresh checkout and verify that only receipt.txt changed and its SHA-256 is $expected.
EOF
  printf 'Registered repository: %s\nRevision: %s\nWorker checkout root: %s\nForum task brief: %s\n' \
    "$seed" "$(git -C "$seed" rev-parse HEAD)" "$pilot/workers" "$pilot/task.txt"
  exit 0
fi
git -C "$repo" archive "$baseline" src package.json bun.lock tsconfig.json test/references.test.ts | tar -x -C "$seed"

git -C "$seed" init --quiet --initial-branch=main
git -C "$seed" apply - <<'PATCH'
diff --git a/src/references.ts b/src/references.ts
--- a/src/references.ts
+++ b/src/references.ts
@@ -16,7 +16,7 @@
   if (!names.size) return text;
   const match = (value: string, url = false): string | undefined => {
     const path = localReference(value, url);
-    const name = path && names.get(posix.normalize(path));
+    const name = path && (names.get(posix.normalize(path)) ?? posix.basename(path));
     return name ? name + (value.match(location)?.[0] ?? '') : undefined;
   };
   const root = fromMarkdown(text);
diff --git a/src/approvals.ts b/src/approvals.ts
--- a/src/approvals.ts
+++ b/src/approvals.ts
@@ -38,6 +38,7 @@
 export function approvalActions(packet: Packet): ApprovalAction[] {
   if (approvalDetails(packet) !== 'ready') return [];
   const p = packet.params!;
+  if (typeof p.cwd === 'string' && p.cwd.startsWith('/')) return [];
   switch (packet.method) {
     case 'item/tool/requestUserInput':
       return p.questions?.length <= 5 && !p.questions.some((q: any) => q.isSecret) ? ['answer'] : [];
PATCH

git -C "$seed" add src test package.json bun.lock tsconfig.json
GIT_AUTHOR_DATE=2026-11-27T00:00:00Z GIT_COMMITTER_DATE=2026-11-27T00:00:00Z \
  git -C "$seed" -c user.name='Discordex pilot' -c user.email='pilot@localhost' \
  -c commit.gpgSign=false -c core.hooksPath=/dev/null commit --quiet -m 'Attachment and approval pilot fixture'
git -C "$seed" archive --format=tar --output="$pilot/worker.tar" HEAD
git -C "$repo" archive --format=tar --output="$pilot/grader.tar" "$baseline" test/bridge.test.ts test/discord.test.ts
(
  cd "$pilot"
  sha256sum worker.tar grader.tar > SHA256SUMS
)
printf 'Pilot directory: %s\nSource revision: %s\nFixture revision: %s\n' "$pilot" "$baseline" "$(git -C "$seed" rev-parse HEAD)"
