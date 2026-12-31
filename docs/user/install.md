# Install Sunbringer

Sunbringer runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install Sunbringer on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Sunbringer first and set up providers from the Welcome page (**Settings → About → Welcome page → Open**) or **Settings → Providers**.

## Command line

Install the `sunbringer` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/poppinzhang/Sunbringer/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/poppinzhang/Sunbringer/main/scripts/install.ps1 | iex
```

Set `SUNBRINGER_CHANNEL=nightly` for nightly builds or `SUNBRINGER_VERSION=<ver>` to pin a version. On macOS and Linux, if the desktop app already set up a newer `sunbringer`, the script keeps it unless you set one of these.

| Task                          | Command                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------- |
| Start server and open web app | `sunbringer` (or `sunbringer ./my-project`)                                     |
| Start server without browser  | `sunbringer serve`                                                              |
| Set up remote access          | `sunbringer up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `sunbringer service install` ([Background service](./background-service.md))    |
| Update                        | `sunbringer update`                                                             |
| Reclaim database space        | `sunbringer doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `sunbringer uninstall`                                                          |

If `sunbringer` reports a server is already running, connect with `sunbringer pair` or pass a separate `--base-dir`. Run `sunbringer --help` for all commands.

### Intel Macs

There is no standalone `sunbringer` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/poppinzhang/Sunbringer
cd Sunbringer && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download a release for macOS, Windows, or Linux from [GitHub Releases](https://github.com/poppinzhang/Sunbringer/releases).

- **Ubuntu and Debian**: `.deb` downloads are available for x86_64 and ARM64 (`uname -m` shows yours). Install the package with `sudo apt install ./Sunbringer-*.deb`. Sunbringer asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./Sunbringer-*.AppImage && ./Sunbringer-*.AppImage`, x86_64 and ARM64). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.

### The `sunbringer` command

The desktop app bundles `sunbringer` and sets it up on first launch (manage anytime under **Settings → About → sunbringer command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `sunbringer app` (or `sunbringer app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Sunbringer manages its own server runtime inside WSL automatically. With **WSL only** on, the `sunbringer` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

Build and install the iOS or Android client from source (see [apps/mobile/README.md](../../apps/mobile/README.md)) or from a [GitHub Release](https://github.com/poppinzhang/Sunbringer/releases) build. The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers**, select the environment, and choose **Add provider** for each agent you use. Installation and sign-in always happen on the **environment's machine**; when the agent is missing and the host supports automatic installation, open the provider and choose **Install**. To remove one, open it and choose **Delete Provider** from its **⋯** menu (its CLI installation and chat history stay).

The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when Sunbringer can't update that installation.

| Provider             | Install and authenticate                                                                                                                | Guide                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **Codex**            | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)                       |
| **Claude**           | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)                     |
| **Grok Build**       | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)                   |
| **Antigravity**      | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md)           |
| **OpenCode**         | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)                 |
| **Kiro**             | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)                         |
| **Kimi Code**        | Install [Kimi Code](https://code.kimi.com) (`kimi` v2.9+) in Settings and sign in (`kimi.com` / `kimi.ai`), or set `KIMI_API_KEY`.      | [Kimi Code](./providers-kimi-code.md)               |
| **DeepSeek Harness** | Install `@deepseek-ai/dsh` (Node.js 24.9+), then set `DEEPSEEK_API_KEY` or sign in via `dsh web`.                                       | [DeepSeek Harness](./providers-deepseek-harness.md) |
| **MiniMax Code**     | Install [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) (`mcode`) in Settings and sign in, or set **M Plan API key**.        | [MiniMax Code](./providers-minimax-code.md)         |
| **GLM ZCode**        | Install ZCode Desktop on the server, then sign in to your Z.ai or BigModel subscription or enter a Coding Plan API key in Settings.     | [GLM ZCode](./providers-glm-zcode.md)               |
| **Pi**               | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                             |
| **Muse Code**        | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)                    |
| **fx**               | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                             |
| **GitHub Copilot**   | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)            |
| **ACP Registry**     | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                           |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Sunbringer's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
SUNBRINGER_CODEX_PROBE_TIMEOUT_MS=60000 SUNBRINGER_CLAUDE_PROBE_TIMEOUT_MS=60000 sunbringer serve
```

| Provider         | Environment variable                           |
| ---------------- | ---------------------------------------------- |
| Codex            | `SUNBRINGER_CODEX_PROBE_TIMEOUT_MS`            |
| Claude           | `SUNBRINGER_CLAUDE_PROBE_TIMEOUT_MS`           |
| Grok Build       | `SUNBRINGER_CURSOR_PROBE_TIMEOUT_MS`           |
| Antigravity      | `SUNBRINGER_ANTIGRAVITY_PROBE_TIMEOUT_MS`      |
| Kiro             | `SUNBRINGER_KIRO_PROBE_TIMEOUT_MS`             |
| Kimi Code        | `SUNBRINGER_KIMI_CODE_PROBE_TIMEOUT_MS`        |
| DeepSeek Harness | `SUNBRINGER_DEEPSEEK_HARNESS_PROBE_TIMEOUT_MS` |
| GLM ZCode        | `SUNBRINGER_GLMZCODE_PROBE_TIMEOUT_MS`         |
| fx               | `SUNBRINGER_FX_PROBE_TIMEOUT_MS`               |
| Pi               | `SUNBRINGER_PI_PROBE_TIMEOUT_MS`               |
| Muse Code        | `SUNBRINGER_MUSE_PROBE_TIMEOUT_MS`             |
| OpenCode         | `SUNBRINGER_OPENCODE_PROBE_TIMEOUT_MS`         |
| ACP Registry     | `SUNBRINGER_ACP_REGISTRY_PROBE_TIMEOUT_MS`     |

## Import projects and conversations

Open **Settings → Projects → Import projects and their threads** on the right environment, or **Settings → About → Welcome page → Open**. Choose **Review all** for Claude Code, Codex and Pi sessions active in the last 30 days. Enable Pi under **Add more agents** first. For your home, Downloads or temp directory, add the folder as a project first.

Repeat for more than 100 conversations or 4 GiB per project. Import skips duplicates and inactive sessions older than 30 days. It also skips sessions over 4 GiB, 100,000 records or 32 MiB of retained history. Imported threads keep the first prompt and recent messages (200 total), omitting attachments and tool activity. For an old Sunbringer database, see [V1 recovery](./updating.md#recover-v1-threads).

## Next steps

- [User guide index](./README.md): overview of how Sunbringer works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Sunbringer](./updating.md): keep apps, servers, and providers up to date.
