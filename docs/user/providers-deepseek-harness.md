# DeepSeek Harness

Run [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) in Sunbringer over ACP. DeepSeek Harness is currently a 0.2.x developer preview and its CLI behavior may change between releases.

## Set up DeepSeek Harness

1. Install `@deepseek-ai/dsh` on the server machine (requires Node.js 24.9 or newer):

   ```bash
   npm install -g @deepseek-ai/dsh
   ```

2. Authenticate with one of the two supported methods (they do not fall back to each other):
   - **DeepSeek API key**: Open **Settings → Providers → Add provider → Show more → DeepSeek Harness**, and paste your key into **DeepSeek API key** (`DEEPSEEK_API_KEY`).
   - **DeepSeek Harness account login**: Sign in on the server machine using `dsh web` or the DeepSeek Harness desktop app. Sunbringer reuses the login saved in `DSH_HOME` (`~/.dsh` by default).
3. Enable the provider. Set **Binary path** if `dsh` isn't on the server's `PATH`, or set **DSH_HOME path** to keep sessions and credentials separate across instances.

Sunbringer's background status check runs only `dsh --version` so it never creates empty sessions or triggers sign-in prompts. Because that check cannot see your sign-in, the provider is available as soon as `dsh` is installed. Available models load when a session starts, and sign-in is confirmed once a turn completes. If `dsh` reports a credential error, the provider shows as not authenticated; after you sign in or set a key, refresh the provider status and try again.

## Billing and usage

Usage is billed by DeepSeek against your platform balance. Sunbringer shows a link to check your balance on [DeepSeek Platform](https://platform.deepseek.com/usage) instead of subscription usage windows; see [DeepSeek API pricing](https://api-docs.deepseek.com/quick_start/pricing) for current rates.

## Models and reasoning effort

Available models and **Reasoning effort** levels (`Off`, `Low`, `High`, `Max`) are loaded from `dsh` when a session starts. If you only have a saved DeepSeek Harness account login and no `DEEPSEEK_API_KEY`, Sunbringer automatically routes **Default** to your signed-in account models. Add extra model IDs under **Custom models** if needed.

## Permission modes

- **Supervised**: Runs `dsh` in `read-only` sandbox mode. Read-only inspection runs normally, while file edits and mutating commands request one-time approval (**Allow once** / **Reject**).
- **Auto-accept edits**: Runs `dsh` in `workspace-write` sandbox mode. File edits and sandboxed commands inside the workspace run without prompts, while actions escaping the workspace sandbox request one-time approval (**Allow once** / **Reject**).
- **Full access**: Runs `dsh` in `danger-full-access` mode without sandbox restrictions or approval prompts.

**Auto** uses the same permissions as **Supervised**. A `dsh` session keeps the permissions it was created with. If the next turn needs different permissions, or Sunbringer cannot verify the session’s original mode, Sunbringer starts a fresh session and carries over a summary of the conversation. After **Edit from here**, only the conversation before the edit is carried over.

## Capabilities and limits

- **Step-by-step replies**: `dsh --profile acp` emits completed reasoning and assistant text blocks per step rather than streaming individual tokens.
- **Images**: `dsh` 0.2.x does not advertise inline image prompts over ACP (`promptCapabilities.image: false`), so Sunbringer passes saved attachment paths in the prompt text (and uses inline images automatically if a later `dsh` advertises them).
- **Unsupported ACP features**: Plan mode, conversation forking, `/compact` compaction, clarifying-question cards, and native subagent streams are not exposed by `dsh` over ACP.
- **MCP**: Sunbringer connects its built-in MCP server over HTTP. If `dsh` cannot reach Sunbringer's MCP endpoint during session start or resume, Sunbringer retries without it so chat still works. User-configured MCP servers are never silently dropped; if one fails to connect or lacks an absolute stdio command path, session startup fails naming that server.
