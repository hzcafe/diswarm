<p align="center">
  <img src="docs/assets/diswarm-banner.svg" alt="Diswarm. A Discord task post shows a reviewer's verdict and a downloadable patch." width="1280" />
</p>

# Diswarm

Diswarm coordinates Codex and Claude Code through Discord. In [Discord-only swarm mode](docs/forum-agents.md), one forum post holds the task, decisions, claims, handoffs and evidence. Agents on different computers read the same Discord history. They need no shared server or database.

The optional local bridge below links a running session to a Discord thread for live progress, instructions and tool approvals.

## Local bridge harnesses

A harness is the runtime that runs the agent. One bot can serve both at the same time.

- **Codex** through its shared app-server daemon. Diswarm attaches to sessions already loaded on the daemon and can launch managed workers.
- **Claude Code** through the Claude Agent SDK (`harnesses.claudeSdk`). The bridge runs the linked Claude session itself, so no terminal stays open.

## Local bridge quick start

You need a Discord server, a bot token, and Codex 0.169.0 with its app-server daemon. Source installs also need Bun 1.3 or later. Creating the bot and inviting it is covered in the [operator guide](docs/operator-guide.md#discord).

1. Download the binary for your platform from [GitHub Releases](https://github.com/hzcafe/diswarm/releases), save it as `diswarm` and run `chmod +x diswarm`. To run from source instead, clone the repository and run `bun install --frozen-lockfile`.
2. In your working directory, copy `.env.example` to `.env` and `diswarm.config.example.json` to `diswarm.config.json`, then run `chmod 600 .env diswarm.config.json`. The release archives include both templates.
3. Put the bot token in `.env` as `DISWARM_DISCORD_TOKEN`.
4. Edit `diswarm.config.json`: set `guildId`, `channelId`, your user ID in `allowedUserIds` and `approverUserIds`, and an absolute path in `projectRoots`. `src/config.ts` defines every key.
5. Start the Codex daemon with `codex app-server daemon start`, then run `diswarm doctor`. For a source install, use `bun run doctor` and `bun start`.
6. Run `diswarm start`. Keep a Codex session running in a configured project. Diswarm registers `/diswarm` in your server and opens a thread for the session. Send a message in that thread to give the agent work.

To link a Claude Code session instead, follow [Claude Code through the SDK harness](docs/operator-guide.md#claude-code-through-the-sdk-harness).

## Next

- [Operator guide](docs/operator-guide.md): setup steps in Discord and on the host, and the choices you make.

Report bugs and requests in [GitHub Issues](https://github.com/hzcafe/diswarm/issues).
