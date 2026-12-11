# Kimi Code

Run [Kimi Code](https://code.kimi.com) (`kimi`, v2.9+) in Sunbringer over ACP (`kimi acp`) with built-in device-code sign-in, multi-account isolation, and live subscription quota tracking.

## Set up Kimi Code

1. Open **Settings → Providers**, select your environment, and add **Kimi Code**.
2. Install the Kimi Code CLI (`kimi` v2.9 or newer) on the server machine:
   - **One-click install**: Select the install action on the Kimi Code card in **Settings → Providers** to run the official installer (installs to `~/.kimi-code/bin/kimi`).
   - **Official installer (terminal)**:

     ```bash
     # macOS / Linux
     curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash
     ```

     ```powershell
     # Windows (PowerShell)
     irm https://code.kimi.com/kimi-code/install.ps1 | iex
     ```

   - **npm** (requires Node.js 22.19+):

     ```bash
     npm install -g @moonshot-ai/kimi-code
     ```

3. Authenticate with one of the two supported methods:
   - **Kimi Code subscription (recommended)**: Choose **Sign in** in **Settings → Providers → Kimi Code** to start built-in device-code sign-in (works locally, remotely, and on mobile). Pick **Kimi Code (kimi.com)** (`mainland-cn`) or **Kimi Code Global (kimi.ai)** (`global`) to match your account region. You can also sign out directly from Settings.
   - **Kimi API key (optional)**: Paste your key into **Kimi API key** (`KIMI_API_KEY`) in the provider's environment settings if you prefer API-key billing over a Kimi membership subscription. For a `kimi.ai` API key on a fresh home directory, also set `KIMI_CODE_BASE_URL=https://api.kimi.ai/coding/v1`.

- **Multiple accounts**: Credentials and configuration live in `KIMI_CODE_HOME` (`~/.kimi-code` by default). Add extra Kimi Code instances in **Settings → Providers** with distinct **KIMI_CODE_HOME path** values (for example, `~/.kimi-code-personal`) to keep accounts isolated.
- **Binary path**: Set **Binary path** if `kimi` is installed outside `~/.kimi-code/bin/kimi` and not on the server's `PATH`.
- **Updates**: Click **Update now** in Sunbringer for one-click updates via `kimi upgrade --yes` (native installs) or npm (`@moonshot-ai/kimi-code`).

## Usage and quotas

- **Subscription accounts**: Allow **Usage access** in **Settings → Providers → Kimi Code** (or when prompted in **Usage & Limits**) to show live quota windows directly in Sunbringer—including the 5-hour session window, weekly window, monthly window, and monthly spend cap (when a Booster Wallet spend limit is enabled)—with reset countdowns and quota-aware auto dispatch. See [Usage and limits](./usage.md).
- **API key accounts**: Link out to the Kimi Code Console instead of showing subscription quota windows.

## Models and thinking

Configured models and thinking effort levels load from your Kimi Code configuration and live ACP sessions. Switch models and thinking effort mid-session from the composer picker, or add extra model IDs under **Custom models** in the provider settings.

## Permission modes

Kimi Code enforces permission modes natively over `kimi acp`, and you can switch modes mid-session:

| Mode                  | `kimi acp` mode | Behavior                                                                |
| --------------------- | --------------- | ----------------------------------------------------------------------- |
| **Supervised**        | `default`       | Requests manual approval for tool execution.                            |
| **Auto-accept edits** | `default`       | Falls back to **Supervised** manual approvals.                          |
| **Auto**              | `yolo`          | Runs routine edits and commands automatically; risky actions still ask. |
| **Full access**       | `auto`          | Runs unattended while honoring explicit deny rules.                     |

See [Permission modes](./permission-modes.md) for cross-provider details and push-hook prompts.

## Capabilities

- **Attachments**: Sends inline image attachments directly over `kimi acp`.
- **MCP tools**: Connects HTTP and SSE MCP servers, including Sunbringer's built-in MCP tools.
- **Interactive progress and questions**: Streams todo/plan progress updates and structured clarifying questions in chat, alongside in-session model, thinking, and permission mode switching.
