# Codex Rotator

Codex Rotator is a local-first multi-account dashboard and CLI for the OpenAI Codex desktop experience.

It keeps multiple Codex `auth.json` sessions in an encrypted local vault, refreshes each account's usage windows, and lets you switch the active device auth without logging in and out all day.

## What it does

- Stores multiple ChatGPT/Codex account sessions locally in an encrypted vault
- Adds accounts through the first-party OAuth flow in the dashboard
- Lets you reconnect an existing stored alias when its refresh token is no longer valid
- Keeps same-email accounts separate when they belong to different subscription/account contexts
- Reads exact primary and weekly usage windows per account
- Marks the account that is currently active in Codex
- Recommends the healthiest next account based on refreshed usage data
- Ships as a web app, a Tauri desktop app for macOS, and a standalone CLI

## Local-first design

- The API only binds to `127.0.0.1`
- Stored sessions live in `~/.codex-auth-switcher/store.enc.json`
- The active device session still uses the real `~/.codex/auth.json`
- The dashboard and CLI operate on the same encrypted store and live auth file
- This project does not proxy Codex traffic or replace the Codex model provider

## Desktop install

Download the latest macOS build from the GitHub Releases page:

- [GitHub Releases](https://github.com/eminuckan/codex-rotator/releases)

The current release is an unsigned macOS app bundle / DMG. On first launch, macOS may ask you to confirm that you want to open it.

## CLI

The standalone CLI talks directly to the same local store/auth files as the dashboard. It does not require the local HTTP API to be running.

### Run from source

```bash
npm install
npm run cli -- list
npm run cli -- list --json
npm run cli -- policy show
npm run cli -- policy set --preferred biz1,biz2 --reserve pro1
npm run cli -- rotate
npm run cli -- limits --all
npm run cli -- sync
npm run cli -- use acc1
npm run cli -- refresh tokens --all
npm run cli -- refresh limits --alias acc1
```

### Install the `codex-rotator` command locally

```bash
npm install
npm link
codex-rotator list
codex-rotator list --json
codex-rotator policy show
codex-rotator rotate
codex-rotator limits --all
```

If you only want the command inside this repo without linking it globally, you can also run:

```bash
./bin/codex-rotator.mjs list
```

### Release asset

GitHub Releases also publish a standalone `codex-rotator-<target>` CLI binary alongside the DMG.

### Commands

```text
codex-rotator list
codex-rotator rotate
codex-rotator policy show
codex-rotator policy set --preferred <alias1,alias2> --reserve <alias3>
codex-rotator policy clear
codex-rotator limits --all
codex-rotator limits --alias <alias>
codex-rotator sync [--alias <alias>]
codex-rotator use <alias>
codex-rotator refresh tokens --all
codex-rotator refresh tokens --alias <alias>
codex-rotator refresh limits --all
codex-rotator refresh limits --alias <alias>
```

`list` shows the stored aliases and account metadata. `rotate` selects the healthiest eligible account under the rotation policy and changes device auth only when a different account is selected. `policy show`, `policy set`, and `policy clear` manage that policy. `limits` shows the cached usage snapshot for one or all accounts. `sync` stores the current device auth into the encrypted vault and refreshes that account's limits. `use` writes a stored account back into the live Codex `auth.json` on this device. OAuth add-account remains dashboard/browser-driven.

`refresh tokens --all` attempts every stored account and saves successful refreshes even when another account fails. If any refresh fails, the command exits with code 1 and reports the failed aliases on stderr. For a 401 or 403 token refresh error, use `Reconnect` on that alias in the dashboard to sign in again.

Pass `--json` to any CLI command to emit machine-readable JSON on stdout. In JSON mode, refresh progress and errors stay on stderr so stdout remains safe to pipe into `jq`.

```bash
codex-rotator refresh limits --all --json >/tmp/refresh.json
codex-rotator rotate --json
codex-rotator list --json | jq '.state.recommendedAlias'
```

### Rotation policy

Rotation policy is persistent and local to the encrypted store. It lets you separate normal rotation targets from reserve-only fallbacks and define what counts as safe for a heavy Codex run.

Show the current policy:

```bash
codex-rotator policy show
```

Configure a preferred employer Team account and a reserve personal Pro account, replacing `team` and `pro` with your stored aliases:

```bash
codex-rotator policy set \
  --preferred team \
  --reserve pro \
  --max-primary-used-percent 60 \
  --max-weekly-used-percent 80
```

With that policy in place, `rotate` behaves like this:

- it only considers preferred aliases first
- it selects the eligible account with the lowest weekly usage, then lowest five-hour usage, within the preferred group
- it keeps the current account when that account ranks best
- it falls back to reserve aliases only when no preferred alias is safe
- it leaves device auth unchanged when nothing matches the policy safely

Quota windows are identified by their duration. A weekly-only Pro account is evaluated against the weekly threshold; a Team account with five-hour and weekly windows must meet both thresholds. Accounts with failed refreshes, blocked limits, or unknown window durations are ineligible. The thresholds reserve percentage headroom; they do not predict how many tokens a session can consume.

Reset to the default un-tiered behavior:

```bash
codex-rotator policy clear
```

### Account selection in Pi

The Pi extension picks a stored account for each conversation and moves the conversation when that account can no longer take work. It follows the rotation policy:

- A new conversation starts on the first preferred account, in policy order, that is within the policy's `--max-primary-used-percent` and `--max-weekly-used-percent` thresholds. If none is, it starts on the first reserve account that is not exhausted.
- Before each request, the extension reads the quota of the conversation's account from OpenAI. A preferred account can take the request while it is within the thresholds. A reserve account can take it until a window is exhausted or its limits are blocked. A usage read that gets a server error from OpenAI is retried twice, after one and then two seconds. An account whose quota still cannot be read cannot take the request, and an available extra-credit balance does not make an exhausted account eligible.
- When the conversation's account cannot take a request, the conversation moves to the first account in policy order that can, and stays there. It does not move back when a preferred account recovers, which keeps its prompt cache warm.
- When no account can take the request, the extension stops it before anything is sent.

A move keeps the session ID, transcript, and saved compaction checkpoints. The account is recorded in the session, so follow-up turns, resumed sessions, and forks keep it. A child session that shares remote context with its parent uses the account that owns that context, and stops instead of moving. Without a rotation policy, conversations use Pi's saved login. With zero or one stored account, every conversation uses Pi's normal provider authentication from its next turn.

The quota reads do not write the vault, so parallel Pi sessions and `codex-rotator` commands do not lock each other out. The extension locks the vault only to refresh a token that expires within five minutes; while another process holds the lock, conversations keep using the current token until it expires. Pi's saved login and Codex's device auth file stay separate from these choices.

Requires Pi 1.0.2 or later. Register the accounts in Codex Rotator first. From the cloned repository, install the extension into Pi's user directory:

```bash
mkdir -p "$HOME/.pi/agent/extensions/codex-auth-rotator"
node --input-type=module -e 'console.log(`export { default } from ${JSON.stringify(process.cwd() + "/extensions/pi/index.ts")};`)' > "$HOME/.pi/agent/extensions/codex-auth-rotator/index.ts"
printf '{"enabled":true}\n' > "$HOME/.pi/agent/extensions/codex-auth-rotator/config.json"
```

Run `/reload` in Pi. To move a conversation by hand, wait for its current run to finish and enter `/codex-auth-use <alias>`. The command accepts an account that can take work under the rules above. It keeps the session ID, transcript, and saved compaction checkpoints, and reloads extensions to close connections opened with the previous account. A conversation moved by hand still moves on when its account can no longer take work.

The status shows `Codex account: <alias>`, and a notification names both accounts when a conversation moves. `/codex-auth-rotate` refreshes the stored quotas of every account and reports the conversation's account.

The configuration contains `enabled`; the thresholds belong to `codex-rotator policy`. `CODEX_ROTATOR_PI_CONFIG` selects a different extension configuration file.

### Automatic selection for Codex CLI launches

The generic launcher refreshes limits, calls `rotate`, and forwards the original arguments to the real Codex executable. It stops with an error when refresh or selection is unavailable, or no account meets the policy. Partial refresh failures are reported; selection can still use an account whose refresh succeeded.

```bash
npm link
mkdir -p "$HOME/bin"
ln -s "$(command -v codex-rotator-wrap-codex)" "$HOME/bin/codex"
export PATH="$HOME/bin:$PATH"
```

Add the PATH line to your shell startup file. Use this launcher for sequential CLI runs, since selection writes the shared Codex device auth file. GUI clients must resolve `codex` to the launcher to use it; Pi's direct model requests use the Pi extension. `CODEX_ROTATOR_BYPASS=1 codex ...` explicitly skips the launch checks.

The Pi SDK is a development dependency for extension type checking and SDK integration tests. The extension uses the provider supplied by the running Pi installation.

### Useful env overrides

- `CODEX_SWITCHER_HOME`
- `CODEX_SWITCHER_AUTH_PATH`
- `CODEX_SWITCHER_REFRESH_CONCURRENCY`

## Development

### Requirements

- Node.js 24+
- Bun 1.2+
- Rust stable toolchain
- Xcode Command Line Tools on macOS

### Run the web app

```bash
npm install
npm run dev
```

### Run the Tauri desktop app

```bash
npm install
npm run dev:tauri
```

## Build

### Web build

```bash
npm run build
```

### CLI build

```bash
npm run build:cli
```

CLI release artifacts are generated under:

```text
artifacts/
```

### macOS desktop build

```bash
npm run build:tauri
```

Tauri release artifacts are generated under:

```text
src-tauri/target/release/bundle/
```

## Release workflow

Pushing a tag like `v0.1.0` triggers the GitHub Actions workflow and builds both the macOS app bundle and the standalone CLI asset.

Example:

```bash
git tag v0.1.0
git push origin v0.1.0
```

## Notes

- This is an unofficial utility for local account/session management.
- Usage data availability depends on the upstream ChatGPT/Codex usage endpoints.
- If a newly added account still looks empty, use `Refresh limits` once to force a fresh read.
- If an existing stored account is marked as requiring reconnect, use `Reconnect` on that alias in the dashboard instead of `Add account`.
- Reconnect only succeeds when the browser login resolves to that same stored account identity.
- OAuth add-account is intentionally not exposed through the CLI in this version.
