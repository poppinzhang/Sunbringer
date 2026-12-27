# GLM ZCode

Run [GLM ZCode](https://zcode.z.ai/) (Z.ai / BigModel) natively in Sunbringer using the local ZCode runtime, with built-in browser subscription sign-in (international Z.ai and China mainland BigModel), Coding Plan API key support, live quota tracking, and interactive permissions and planning.

## Set up GLM ZCode

1. Open **Settings → Providers**, select your environment, and add **GLM ZCode**.
2. Install [ZCode Desktop](https://zcode.z.ai/) on the server machine. Sunbringer automatically detects the bundled runtime from:
   - **macOS**: `/Applications/ZCode.app`
   - **Linux**: `/opt/ZCode` or `/usr/lib/zcode`
   - **Windows**: `%LOCALAPPDATA%\Programs\ZCode` or `%ProgramFiles%\ZCode`

   If ZCode is installed elsewhere, set **Command** to your ZCode app bundle, `zcode.cjs`, or CLI entrypoint. Running a standalone `zcode.cjs` outside ZCode Desktop (such as `/usr/lib/zcode`) requires Node.js 22+ on `PATH`.

3. Sign in from **Settings → Providers → GLM ZCode** using one of the supported methods:
   - **Z.ai subscription** or **BigModel subscription**: Complete browser sign-in (works locally, remotely over LAN, SSH, or Tailscale, and on mobile). Sunbringer manages credentials independently per instance without prompting for ZCode Desktop's OS keychain.
   - **Z.ai API key** or **BigModel API key**: Enter your Coding Plan API key in the sign-in flow, or set `ZAI_API_KEY` or `BIGMODEL_API_KEY` in the instance's environment settings.

- **Multiple accounts**: Add extra GLM ZCode instances in **Settings → Providers**. Each instance stores its own credentials and session data independently (with an optional **Config folder**, `ZCODE_DATA_BASE_DIR`).

## Usage and quotas

- **Live quota windows**: Both subscription sign-in and Coding Plan API keys display live quota windows in Sunbringer's **Usage & Limits** view—including the 5-hour session prompt pool, weekly prompt pool (when returned by your plan), and monthly MCP/tools pool—along with reset countdowns, your Coding Plan tier, and quota-aware auto dispatch (only prompt pools gate model dispatch; monthly tool limits stay informational). See [Usage and limits](./usage.md).
- **Reset credits**: Subscription accounts also surface available Coding Plan reset credits when offered by ZCode.

## Models and reasoning

Supports **GLM-5.3** (default, 1M context, reasoning levels `low`, `high`, and `max`), **GLM-5.3-Flash** (multimodal), **GLM-5.2**, and **GLM-5-Turbo**, with live catalog updates from active sessions and in-session model and reasoning switching from the composer picker.

## Permission modes and Plan mode

GLM ZCode enforces permission and planning modes natively, and you can switch modes mid-session:

| Mode                  | ZCode mode | Behavior                                                                                       |
| --------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| **Supervised**        | `build`    | Asks for approval before workspace edits and shell commands.                                   |
| **Auto-accept edits** | `edit`     | Applies workspace edits automatically while asking for shell commands and higher-risk actions. |
| **Full access**       | `yolo`     | Runs commands and edits without approval prompts.                                              |
| **Plan mode**         | `plan`     | Read-only planning with interactive plan approval and revision feedback.                       |

See [Permission modes](./permission-modes.md) for cross-provider details and push-hook prompts.

## Capabilities

- **MCP tools**: Injects configured MCP servers natively, including Sunbringer's built-in MCP tools.
- **Interactive questions**: Displays structured multi-question prompts directly in chat.
- **Sessions**: Supports session resume, conversation compaction, and head-of-thread forking (earlier turns fork through portable context handoff without modifying workspace files).
