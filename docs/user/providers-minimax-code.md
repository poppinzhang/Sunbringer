# MiniMax Code

Run MiniMax's official [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) CLI (`mcode`, 0.8.4+) in Sunbringer over ACP (`mcode acp`).

## Set up MiniMax Code

1. Open **Settings → Providers → Add provider → Show more → MiniMax Code** and add the provider.
2. Install `mcode` on the server machine using the install action on the provider card in **Settings → Providers**, or run MiniMax's installer in a terminal:
   - macOS / Linux: `curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash`
   - Windows (PowerShell): `irm https://filecdn.minimax.chat/public/install.ps1 | iex`
3. Enable the provider and choose **Account region** (**Global** by default, or **Mainland China**). Set **Binary path** if `mcode` (default `mcode`, installed under `~/.minimax-code`) is elsewhere and not on the server's `PATH`.
4. Authenticate with either method:
   - **Subscription sign-in**: With the provider enabled, choose **Sign in** in **Settings → Providers → MiniMax Code**. Sunbringer runs `mcode`'s device sign-in for the selected region and shows a verification URL and one-time code—open the URL in your browser and enter the code. Settings then shows your account state and offers **Sign out**.
   - **M Plan API key (optional)**: Paste your key (`sk-cp-…`) into **M Plan API key** (`MCODE_PROVIDER_API_KEY`) in the instance's settings to use key authentication instead of device sign-in. While a key is set, **Sign in** and **Sign out** are hidden and your `~/.minimax` subscription login is left untouched; removing the key clears the local key configuration and returns to subscription sign-in.

For remote sign-out, run `mcode logout --region global` or `mcode logout --region cn` in a terminal on the server using the instance’s `MINIMAX_DATA_DIR`. Open the printed URL in your own browser to finish signing out.

- **Accounts and keys are per region**: **Global** and **Mainland China** have separate accounts, credentials, and quotas—match **Account region** to where your subscription or key was created. If you sign in from a terminal yourself instead of Settings, pass `mcode login --region global` or `mcode login --region cn` explicitly (standalone `mcode login` defaults to Mainland China, whereas Sunbringer defaults to **Global**).
- **M Plan keys vs. platform API keys**: **M Plan API key** takes an M Plan coding subscription key (`sk-cp-…`), not a pay-as-you-go MiniMax Open Platform key (`sk-api-…`); the two are not interchangeable. Set it on the provider instance in Settings—Sunbringer ignores `MCODE_PROVIDER_API_KEY` inherited from the server shell so it cannot override subscription instances.
- **Multiple accounts in one region**: Add another MiniMax Code instance in **Settings → Providers** and set a distinct `MINIMAX_DATA_DIR` (for example, `~/.minimax-work`) in its environment variables. Update `mcode` manually by re-running MiniMax's installer.

## Remaining quota

Sunbringer displays remaining percentage and reset times across **Usage → Limits**, `/usage-limits`, thread details, and quota-aware auto dispatch for the five-hour and weekly windows your plan reports (unmetered windows, such as the five-hour window on Scale plans, are omitted). If your plan reports a metered video allowance, it appears separately.

Grant **Usage access** in **Usage** or **Settings → Providers → MiniMax Code** to read quota with either your subscription sign-in or your M Plan API key. You can turn it off in provider settings. If MiniMax rejects a subscription quota read, Sunbringer shows that quota is unavailable for that sign-in. An expired access token can be retried after `mcode` renews it.

## Models and thinking effort

Available models (such as `MiniMax-M4`, `MiniMax-M3.1-Flash`, and `MiniMax-M3`) and the active model's **Thinking effort** levels load from `mcode acp` when a session starts, and both can be switched mid-session from the composer. Before the first session, choose **MiniMax Code default**. Under **Custom models**, use an ID from your profile, such as `minimax/MiniMax-M3#thinking`. The CLI also accepts unambiguous model names and its older encoded IDs.

## Permission modes

- **Supervised**: Runs `mcode` with `permissionMode` set to `default`, requesting approval for edits and commands.
- **Auto**: Runs `mcode` with `permissionMode` set to `auto`, using MiniMax Code's native automatic approval mode.
- **Full access**: Runs `mcode` with `permissionMode` set to `bypassPermissions`, running without approval prompts.

**Auto-accept edits** is not supported and falls back to **Supervised**. Permission modes can be switched mid-session. **Plan** mode uses the native plan mode when the session offers it.

## Capabilities and limits

- **Sessions, images, and MCP**: Supports native session resume and conversation forking (pinned to the session's original working directory), inline image attachments, proposed plan reviews in **Plan** mode, clarifying-question prompts, and MCP servers over HTTP, SSE, or stdio (including Sunbringer's built-in MCP server).
- **Limits**: MiniMax Code does not support in-place conversation rollback or application text generation (thread titles, commit messages, PR descriptions, review guides, and voice transcript cleanup).
