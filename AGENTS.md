# Diswarm

A self-hosted Discord bridge and task board for coding agents, on Bun and TypeScript. Codex runs through its app-server daemon (`src/codex-sessions.ts`) and Claude Code through the Agent SDK (`src/claude-sdk.ts`). Both implement `SessionHarness`. Swarm workers implement `WorkerLauncher`.

- `bun run check` type-checks. `bun test test/<name>.test.ts` runs one file. The whole suite takes about seven minutes, so run the files for what you changed plus `test/harness-parity.test.ts`, and leave the rest to CI.
- Tests use fakes for Discord, the Codex daemon and the Claude SDK. Never contact the live services from a test.
- Put a rule where a machine checks it: a type, a transition table or a test. Write prose only for a trade-off no check can assert.
