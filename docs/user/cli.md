# CLI reference (`sunbringer`)

The `sunbringer` command runs and manages Sunbringer servers, background services, remote access, threads, workflows, and diagnostics. Run `sunbringer --help` or `sunbringer <command> --help` for full flags.

See [Install Sunbringer](./install.md#command-line) for installation.

## Running and connecting

| Command                                  | Description                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `sunbringer [path]` / `sunbringer start` | Start a foreground server and open the web app (optionally in a project directory).                                |
| `sunbringer serve`                       | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).       |
| `sunbringer app [path]`                  | Open a directory as a project/thread in the running desktop app.                                                   |
| `sunbringer up`                          | Interactive setup for remote access over LAN and Tailscale plus background service (`--lan`, `--no-lan`, `--yes`). |
| `sunbringer status`                      | Show how other devices can reach this host (`--json`).                                                             |
| `sunbringer pair`                        | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                      |

## Background service and updates

| Command                       | Description                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sunbringer service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `sunbringer update [version]` | Update `sunbringer` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                            |
| `sunbringer install`          | Install this version as the `sunbringer` command. To install the background service, run `sunbringer service install`.                              |
| `sunbringer uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.sunbringer/userdata` and `service.env`).                                |

## Threads, projects, and workflows

| Command               | Description                                                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sunbringer thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--local`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-sunbringer-thread). |
| `sunbringer project`  | Manage projects on the host (e.g. `sunbringer project add <path> --track <folder>`).                                                                                                                                                                                |
| `sunbringer workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                                              |

## Environments, auth, themes, and policy

| Command                  | Description                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sunbringer environment` | Show or set the server name with `sunbringer environment name [name]` or restore the machine name with `--reset`. Link or manage peer environments (`sunbringer environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `sunbringer auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                                                                                                                                |
| `sunbringer theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                                                                               |
| `sunbringer policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                                                                           |

## Diagnostics and maintenance

| Command                    | Description                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `sunbringer doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `sunbringer browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `sunbringer browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `sunbringer trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `sunbringer triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Sunbringer triage playbook.            |
