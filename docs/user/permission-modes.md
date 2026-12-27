# Permission modes

Permission modes control when an agent must ask for your approval before running commands or editing files. Set the mode per thread from the composer (`mod+shift+a` or the model picker's **Permissions** menu).

Configure the default for new threads in **Settings → Threads → New threads → Permissions** (default: **Full access**; projects can override). Administrators can cap available modes with a [managed policy](./managed-policy.md#permission-modes).

| Mode                  | Behavior                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                          |
| **Auto-accept edits** | Approves file edits automatically; commands and other actions may still ask.              |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about risky ones. |
| **Full access**       | Runs commands and edits without approval prompts.                                         |

Permission modes never stop an agent from asking clarifying questions. Subagent approval requests appear in the parent conversation with the subagent's name so you can approve without switching threads.

## Remembering Sunbringer tool approvals

When Codex asks to run a built-in Sunbringer tool, such as starting a delegate, choose **Always allow in this project** to remember your approval for that tool and Codex instance. New threads in the same project use the saved approval.

Open **Settings → Tools → Sunbringer tools** to revoke an approval. On mobile, open **Settings → Threads → Sunbringer tools**. **Reset all** clears the approvals shown by your current filters.

## Git push hooks below Full access

When an agent below **Full access** opens a PR using Sunbringer's built-in pull request tool and the push would execute local Git hooks (`pre-push`, `reference-transaction`, or `hook.<name>.command`), Sunbringer prompts you every time—naming the branch and hook files/commands—before pushing.

- Declining cancels the push. There is no "always allow" option, and Plan mode prompts too.
- Providers that can't show this prompt push without running hooks and inform the agent.
- Direct shell commands (`git push`, `gh pr create`) follow the provider's normal command approval rules instead.

## Provider differences

Providers enforce permissions differently, and some read-only actions proceed even in **Supervised**:

- **Auto mode**: Supported by Codex, Claude, Grok Build, Antigravity (account-dependent; falls back to Supervised if unavailable), Kimi Code, MiniMax Code, Muse Code, fx, and GitHub Copilot. Providers without an equivalent (including OpenCode) fall back to asking.
- **Claude**: In **Auto**, asks about actions its review leaves open (unavailable if disabled in Claude settings or by the model). If its review or a command rule blocks an action without asking, the thread shows what was blocked and why. When Claude stops there instead of finding another way, the thread is marked **Needs you** and does not settle automatically until you open it (a delegated thread still settles; its parent gets the reason). An action refused by your own hook or a file path rule shows only as a failed tool call. In **Full access**, Claude's own settings can still require approval, and dangerous removals are blocked, as are PowerShell commands Claude can't check because they contain `using module`, `using assembly`, `#requires`, or `Import-DscResource`, which can load code. While an approval is pending, typing a reply declines it with feedback directly to that agent or subagent.
- **Codex**: In **Full access**, skips dangerous-command prompts, though managed network restrictions can still prompt unless commands were allowed for the session.
  Codex offers only the modes your organization's `requirements.toml` or device management allows. If it rules out `danger-full-access`, **Full access** is unavailable and a thread already set to it runs in **Supervised**; if it also rules out `read-only`, pick a mode Codex offers. This covers sandbox requirements only, not approval-policy requirements, and when Codex can't report its requirements every mode stays offered.
- **Grok Build**: Restricted modes enable the SDK sandbox where supported. See the [Windows permission limits](./providers-grok.md#capabilities-and-limits).
- **fx**: No **Auto-accept edits**; **Full access** requires fx 0.0.14+ (otherwise falls back to Supervised).
- **Muse Code**: No **Auto-accept edits** (falls back to Supervised).
- **Kiro**: Only **Supervised** and **Full access** (other modes fall back to Supervised). In Supervised, Kiro also asks you to review turn file changes; see [Kiro](./providers-kiro.md#permission-modes).
- **Kimi Code**: Enforces modes natively over `kimi acp`—**Supervised** (`default`, manual approval for tool execution), **Auto** (`yolo`, runs routine edits and commands automatically while risky actions still ask), and **Full access** (`auto`, runs unattended while honoring explicit deny rules); **Auto-accept edits** falls back to Supervised. Modes can also be switched mid-session. See [Kimi Code](./providers-kimi-code.md#permission-modes).
- **DeepSeek Harness**: Supports **Supervised** (`read-only` sandbox with one-time approval escalation), **Auto-accept edits** (`workspace-write` sandbox with one-time escalation outside the workspace), and **Full access** (`danger-full-access`); **Auto** falls back to Supervised. Sunbringer resumes a `dsh` session only when its original permissions match the next turn. Otherwise it opens a fresh session with a conversation summary. After **Edit from here**, the summary covers only the history you kept. See [DeepSeek Harness](./providers-deepseek-harness.md#permission-modes).
- **MiniMax Code**: Supports **Supervised** (`default`), **Auto** (`auto`), and **Full access** (`bypassPermissions`) natively over `mcode acp`, switchable mid-session; no **Auto-accept edits** (falls back to Supervised). See [MiniMax Code](./providers-minimax-code.md#permission-modes).
- **GLM ZCode** enforces **Supervised** (`build`), **Auto-accept edits** (`edit`), and **Full access** (`yolo`). **Plan mode** (`plan`) lets you review a proposed plan before implementation. See [GLM ZCode](./providers-glm-zcode.md#permission-modes-and-plan-mode).
- **Antigravity**: May still send native approval prompts in **Full access**.
- **GitHub Copilot**: In every mode, reads workspace files and runs commands it considers read-only without asking; see [GitHub Copilot](./providers-copilot.md#permission-modes).
- **ACP Registry agents**: Sunbringer answers their approval requests according to the selected mode; see [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

See the [provider guides](./install.md#providers) for provider-specific setup and limits.
