# FAQ

## Is Sunbringer a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. Sunbringer drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, DeepSeek Harness, Kimi Code, MiniMax Code, Pi, Muse Code, fx, GitHub Copilot, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use Sunbringer instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `sunbringer up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (Apache-2.0)**: Fork the source code under your own branding if you ever want something different.

## Can I use Sunbringer with my Claude Code subscription?

Yes.

## How much does Sunbringer cost?

Nothing. There is no way to pay for Sunbringer: the source code is free and open source (Apache-2.0), and you keep paying your own model/agent providers as you already do.

## Can I fork or redistribute Sunbringer?

Yes. Sunbringer's source code is available under the [Apache License, Version 2.0](../../LICENSE); code derived from upstream keeps its original MIT notices in [LICENSE-upstream](../../LICENSE-upstream). If you redistribute it, with or without changes, give recipients a copy of the Apache License, mark the files you changed, and keep the copyright and attribution notices from the source, including the MIT copyright and permission notice for the upstream-derived code. The licenses cover the source code, not the Sunbringer name or branding: if you publish a fork or custom build, give it your own name and make clear that it is unofficial.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in Sunbringer drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update Sunbringer](./updating.md) on the machine running your agents.

## How do I use Sunbringer remotely?

Your agents run wherever the Sunbringer server runs (desktop, server, or VPS). Run `sunbringer up` on that machine and connect over LAN pairing or Tailscale. See [Remote access](./remote-access.md).

## How do I use Sunbringer on my phone?

Install the mobile app from source or a release build ([Mobile app](./install.md#mobile-app)) and connect it to your computer with a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Remote access](./remote-access.md).

## Why does my remote connection keep failing?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. Tailscale also works well when the LAN route is unreliable. See [Remote access](./remote-access.md).

## Will I get banned for using my subscription?

No. Sunbringer stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

Sunbringer intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), Sunbringer can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does Sunbringer support local models?

No. Sunbringer focuses on frontier coding agents.

## Does my code go to external Sunbringer servers?

No. Code and prompts go directly from your machine to your chosen provider, not to us. Sunbringer sends no product usage events. See [Diagnostic data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `sunbringer` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
