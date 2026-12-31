# FAQ

## What do I pay for?

Sunbringer is free. Use your existing Claude Code subscription or another [provider account](./install.md#providers). There is no way to pay for Sunbringer.

## Can I add a bunch of accounts for one provider?

Add separate work and personal accounts for [Codex](./providers-codex.md#use-multiple-accounts) or [Claude](./providers-claude.md#multiple-accounts-and-presets). Sunbringer can [show pooled limits](./usage.md#connect-a-cliproxyapi-hub) but won't rotate accounts for you. Check your provider's terms.

## Can I use local models or an API key?

See [Claude routers](./providers-claude.md#openrouter-and-local-routers) and [text generation](./text-generation.md) for titles and summaries. Chat requires a configured agent.

## Where does my code go?

Your host runs the agent, which sends context straight to its provider. Phones and browsers connect to your host over your own network or [Tailscale](./remote-access.md). Sunbringer sends no product usage events. See [Diagnostic data](./telemetry.md).

## Why is my provider missing?

Check the CLI and sign-in on the host. Set its [Command](./install.md#providers) if the server uses a different `PATH`. For connection failures open **Settings → Environments**, select the machine and choose **Details**. The first failed check identifies the cause.

## Open source licenses

Open **Settings → About → Legal → Open source licenses → View licenses** or **Settings → About Sunbringer → Open source licenses** on mobile.

Sunbringer's source code is available under the [Apache License, Version 2.0](../../LICENSE); code derived from upstream keeps its original MIT notices in [LICENSE-upstream](../../LICENSE-upstream). If you redistribute it, with or without changes, give recipients a copy of the Apache License, mark the files you changed, and keep the copyright and attribution notices from the source, including the MIT copyright and permission notice for the upstream-derived code. The licenses cover the source code, not the Sunbringer name or branding: if you publish a fork or custom build, give it your own name and make clear that it is unofficial.
