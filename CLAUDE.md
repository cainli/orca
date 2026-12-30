# Fork maintenance (cainli/orca)

Upstream repo rules in [AGENTS.md](./AGENTS.md) always apply. This file adds fork-specific constraints.

## Branch topology

- `main` mirrors upstream `stablyai/orca`. Never commit to it directly; it only moves via the sync script.
- `feat/npm-release` — npm packaging line (esbuild single-file bundle, `.github/workflows/release-npm.yml`). Base for the branch below.
- `feat/wecom-bot` — WeCom smart-bot long-connection connector (`src/main/wecom/`, built off `src/main/lark/` patterns). Rebase it onto `feat/npm-release`, never onto `main` directly.

## Syncing with upstream

This clone is shallow (`--depth 1`); the full history is ~7GB. **Never run a bare `git fetch upstream`.** The only sanctioned flow:

```bash
config/scripts/fork-maintenance/sync-upstream.sh          # sync + rebase + push
config/scripts/fork-maintenance/sync-upstream.sh --no-push # leave the result unpushed for review
```

On rebase conflicts, expected hot spots (files both sides touch often): `src/renderer/src/components/bots/connectors/bot-connectors.ts`, `src/shared/connectors/chat-app-registry.ts`, `src/shared/bots/core/bot-record-schemas.ts`, `src/main/connector-cloud/connector-host-install.ts`, `en.json`/`zh.json` i18n catalogs, and the folder-cycle ratchet baseline under `config/scripts/static-analysis/`. If a shallow-boundary error appears, `git fetch origin main --depth 200` first.

After a sync that moved `main`, rebuild artifacts before serving/bundling: `pnpm build:cli`, and for headless runs `pnpm build:orcad-template --targets darwin-arm64` (its prerequisites: `pnpm build:mobile-web`, `pnpm build:electron-vite`).

## Headless debug serve (no desktop app, new code)

```bash
ORCA_APP_EXECUTABLE="$(which node)" ORCA_SERVE_RUNTIME=orcad ORCA_USER_DATA_PATH=<dir> \
  node out/cli/index.js serve --json
```

`ORCA_APP_EXECUTABLE` pointing at plain node makes serve selection skip the installed app's bundled orcad template and use this checkout's `out/orcad-template`. RPC can then be driven directly through the compiled client (`out/cli/runtime/connection/transport.js` `sendRequest` + profile metadata). Note: headless profiles have no keychain, so connector credentials store in plaintext — always delete the `ORCA_USER_DATA_PATH` dir after debugging.

## Release artifacts

- npm package: `node config/scripts/cli-distribution/package-cli-npm.mjs` → `dist/npm-package/` (tarball ~2.9MB, version stamped from root `package.json`). Publish is wired to `.github/workflows/release-npm.yml` (needs `NPM_TOKEN` secret).
- WeCom connector user docs: `docs/connectors/wecom.md`.
- Project plans and verified sync/debug procedures: `~/dev/workspace/orca-plans/` (outside the repo, not committed).
