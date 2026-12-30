# @cainli/orca

Command-line client for [Orca](https://github.com/stablyai/orca) — the agentic development environment that runs a fleet of bots on your own Claude Code / Codex.

This package ships the **CLI client only**. It connects to a running Orca runtime and gives you ~466 commands for orchestration, terminals, worktrees, chat, MCP and every connector.

## Prerequisites

You need an Orca runtime to connect to — the CLI does not embed one:

- Install the **Orca desktop app** from <https://github.com/stablyai/orca/releases>, or
- Point the CLI at a **self-hosted `orcad`** server.

## Install

Requires **Node.js >= 24**. macOS and Linux (Windows is not packaged yet).

```sh
npm install -g @cainli/orca
```

## Pair with your Orca

With the desktop app running on this machine, most commands pair automatically:

```sh
orca status
```

To pair with a remote Orca server, use a pairing code from that server's app (`orca://pair?...` URL):

```sh
orca status --pairing-code "orca://pair?code=..."
# Save it for later use instead of passing it every time:
orca environment add --name work-laptop --pairing-code "orca://pair?code=..."
orca status --environment work-laptop
```

## Platform notes

- `orca serve` and `orca open` launch the **Orca desktop app**, so they only work on a machine where the app is installed. On a headless machine they fail with a clear error — run the desktop app elsewhere or use a self-hosted `orcad` and connect with `orca status --environment ...`.
- The default profile lives at `~/Library/Application Support/orca` on macOS and is shared with the desktop app.

## License

MIT
