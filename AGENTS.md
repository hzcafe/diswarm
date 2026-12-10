# Diswarm

A self-hosted Discord bridge and task board for coding agents, on Bun and TypeScript. Codex runs through its app-server daemon (`src/codex-sessions.ts`) and Claude Code through the Agent SDK (`src/claude-sdk.ts`). Both implement `SessionHarness`. Swarm workers implement `WorkerLauncher`.

- `bun run verify` checks a change the way CI does: types, the rule checks, the tests the change affects, and each changed test several times over. `bun run verify full` is CI's whole check job, and `bun run verify live` drives the real agents with Discord faked.
- A rule lives where a machine checks it: a type, a transition table or a test. `test/prose.test.ts` rejects a comment or an instruction here that states one, so prose is left for the reason no check can assert.
