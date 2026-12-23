# MCP servers and skills

Sunbringer can add MCP servers to the agent sessions on an environment, hide skills from its agents,
and share your skills among all of them. Add, edit and remove servers in **Settings → Tools**, or ask
an agent to add one: it asks you for any key in a private card. Either way, a value marked **Secret**
goes to Sunbringer's secret store, never into settings.json. You can also edit the environment's
`<sunbringer-home>/userdata/settings.json` (`~/.sunbringer/userdata/settings.json` by default)
yourself. Sunbringer reads the file as soon as it's saved. Agent sessions get the change when they
next start.

The mobile app has the same page, and you can add, edit and remove servers there too.

**Found in your agents** in Settings → Tools lists the servers Claude, Codex, Grok Build, Kiro,
Antigravity and fx load from their own config files on that environment. **Add** copies one
into Sunbringer's list, so every agent gets it. `${NAME}` references come along; keys and other values
written into the agent's config don't, so the form asks for them again. Sunbringer never changes those
files. A server that signs in with OAuth needs signing in again in Sunbringer.

If the file isn't valid JSON or holds a value Sunbringer can't read, Sunbringer runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

Sunbringer fills in variables when an agent session starts, from the environment Sunbringer runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. Sunbringer reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In Settings → Tools, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

With **Settings → Labs → MCP gateway** on, Sunbringer signs in to such servers itself, and every agent
that gets your servers reaches them through Sunbringer, which keeps the sign-in out of the agent's
config. With it off, only Claude and Codex use `oauth`; other agents connect without it.

The gateway can also start command servers on demand in Claude sessions. The first session
starts the server and saves the tool list Claude receives. Later sessions in the same project,
including other worktrees, see those tools immediately and start the server on first use.
Changing the server or its environment can require a new list. Servers that return a list
in multiple pages start with every session because the next page can depend on that process.

After 15 minutes, or longer if the server requests it, the next session that uses the server
refreshes the list in the background. If the tool list is empty, more than four hours old,
or the server reported a change and never sent a new list, the next session starts the server
to get a new list. Each session has its own process, so the server can ask for consent again
when it starts. If a connected server exits, the next call starts a new process. If startup
fails, open the command palette and select **Restart agent session**, or start a new thread.

This applies to servers in Settings → Tools and your user `~/.claude.json`. If an administrator
manages MCP servers, your settings allow or deny specific servers, or your project sets `env`
in Claude settings, Claude handles startup. The same applies when launch flags change which
servers or settings Claude loads. Claude starts user commands with variable references so
expanded values stay off disk. For other user commands, Sunbringer keeps Claude's startup rules
in a private settings file until Claude exits.

Project and plugin servers stay with Claude. A subagent that uses the exact same command and
arguments as a user server can lose access to that command.
For these servers, or for one that must start right away to watch files or open a port, turn on
**Start with every Claude session** in Settings → Tools. This applies to every server with the
same name across all projects in the environment.

Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and
`t3-code-direct` are taken by Sunbringer's own servers.

These servers come on top of the ones each agent loads from its own config, which Sunbringer never
edits. Claude, Codex, Grok Build, OpenCode and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
Sunbringer signed in to through the MCP gateway. OpenCode 1.x gets
them only when Sunbringer starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it.

### Share skills with every agent

Each agent keeps its own skills folder, so a skill you made for one agent is missing from the others.
Turn on skill sharing to give every agent on the environment each of your skills:

```json
{
  "skillSharing": { "enabled": true, "excludedSkills": ["prepare-pr"] }
}
```

Sunbringer links each skill folder it finds in your agents' skills folders, such as
`~/.claude/skills`, `~/.codex/skills` and `~/.cursor/skills`, into `~/.agents/skills`, which most
agents read. Claude and Antigravity don't read that folder, so Sunbringer also links your skills into
the `skills` folder of each Claude you've turned on and, with Antigravity on, into
`~/.gemini/config/skills`. Your skills stay where they are: Sunbringer only adds links, and never
replaces a folder or link that already has a skill's name. When two folders have a skill of the same
name, the one in `~/.agents/skills` wins, then Codex's, then Claude's.

Sunbringer looks for new skills when it starts, when you change these settings or your agents, and
after each turn, so a skill an agent just wrote reaches the others. Claude picks up a new skill right
away; other agents may need a new thread, or **Restart agent session**, to see it.

List a skill's name under `excludedSkills` to keep it from being shared. Excluding a skill or turning
sharing off removes the links Sunbringer made, and nothing else: your skills, and any link you made
yourself, stay.

## Per project

Ask an agent to add a server for one project only, or to switch one off there. Select the project
in **Settings → Tools** to see the servers it adds, sign in to or out of one, or remove it. In the
file, `projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
