# Running Sunbringer in the background

## Manage the service

Install the `sunbringer` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------- |
| Set up access from other devices        | `sunbringer up`                                                           |
| Check how other devices reach it        | `sunbringer status`                                                       |
| Install and start (or repair)           | `sunbringer service install`                                              |
| Check status and log path               | `sunbringer service status`                                               |
| Update to a newer release               | `sunbringer update`                                                       |
| Restart                                 | `sunbringer service restart`                                              |
| Stop and remove from startup            | `sunbringer service uninstall`                                            |
| Remove service, launcher, and downloads | `sunbringer uninstall` (keeps `~/.sunbringer/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `sunbringer pair` or `sunbringer up` on the host to connect a device.
- `sunbringer update` asks before restarting (pass `--yes` in scripts). Pin a version with `sunbringer update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Use the desktop app on the same computer

Only one server can use a Sunbringer home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, run `sunbringer pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `sunbringer service uninstall`, then turn **Local environment** back on.

## Local network and Tailscale access

New services bind to localhost only:

- **Built-in Tailscale**: Run `sunbringer up --tailnet` (sets `SUNBRINGER_TAILNET=true` in `service.env`; pass `--tailnet-control-url https://...` for Headscale) to join a tailnet with Sunbringer's built-in node without exposing a port on your LAN, or `sunbringer up --no-tailnet` to disable it. Run `sunbringer tailnet status` for the sign-in link and tailnet addresses (see [Built-in Tailscale](./remote-access.md#built-in-tailscale)).
- **Local network**: Run `sunbringer up --lan` (sets `SUNBRINGER_LAN=true` in `service.env`) to listen on LAN and system Tailscale addresses for direct desktop/mobile connections, or `sunbringer up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `SUNBRINGER_HOST` overrides `SUNBRINGER_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Sunbringer home directory (`~/.sunbringer/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
SUNBRINGER_PORT=3773
SUNBRINGER_HOST=127.0.0.1
```

- `PATH`, `SUNBRINGER_HOME`, `SUNBRINGER_BOOT_SERVICE_UNIT`, and `SUNBRINGER_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `sunbringer service restart` after editing (and `chmod 600 ~/.sunbringer/service.env` if it holds secrets).

If an agent is missing, set **Settings → Providers → Command** to its absolute path on the host. After restarting, check `sunbringer service status` and refresh the provider.

## Keep running after logout

- Linux needs systemd user services and lingering. For memory pressure run `sunbringer service protect` as your user, review the changes before granting sudo, then restart the service. Reverse with `sunbringer service protect --undo`.
- On macOS and Windows stay logged in and lock the screen. On macOS, if protected folders fail, grant Full Disk Access to the `sunbringer` path in `~/Library/LaunchAgents/com.sunbringer.app.service.plist`.

## Troubleshooting

Run `sunbringer service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run Sunbringer as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                              |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                   |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status sunbringer.service`, then run `sunbringer service install`.                                             |
| `restart-pending`                      | Run `sunbringer service restart` to switch to the newly installed version.                                                                         |

For connection issues, see [Remote access](./remote-access.md) and [Diagnostics](./diagnostics.md).

## Reclaim database space

**Settings → Labs → Delete old tool calls** permanently removes older tool details and reasoning above 1 GiB, including inactive subagent output after two days and ordinary thread output after 30. Compaction can shorten older calls after two days. Messages remain. Turn this off on each host to stop deletion. Lost details stay lost and long outputs can still be truncated.

Space returns gradually. **Settings → Maintenance → Reclaim** forces compaction and **stops running agents**. Older databases need this once before they shrink automatically.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
sunbringer doctor          # Interactive repair (auto-stops/restarts a background service)
sunbringer doctor --dry-run
sunbringer doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `sunbringer doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
