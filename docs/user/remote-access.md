# Remote access

Drive Sunbringer from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

Set the server name in **Settings → Environments → Rename environment**, or run `sunbringer environment name "Studio"` on the host. Devices follow that name unless they have their own alias. To use a different name on one device, edit **Name on this device** there. Clear that field to follow the server again. Running `sunbringer environment name --reset` restores the host's machine name.

Closing the desktop app's last window stops its local server on Windows and Linux. Turn on **Settings → Labs → Keep running in tray** to keep Sunbringer in the system tray instead, where it can still notify you, until you choose **Quit** from the tray icon. On Linux, this needs a desktop with a system tray. Use the [background service](./background-service.md) for unattended access.

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `sunbringer up --lan` (background service) or `sunbringer serve --lan` (foreground), then run `sunbringer pair` to generate a QR code / pairing URL (`sunbringer://pair` opens directly in the desktop app).
- **Browsers and certificates**: A browser page served over HTTPS cannot reach a plain HTTP host, so for plain HTTP on a LAN open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH). Sunbringer automatically learns LAN and Tailscale routes when network access is enabled. It reconnects over the route that worked last, then moves to a higher-priority route once that one is connected, so switching never interrupts your session. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `sunbringer serve --tailscale-serve` or `sunbringer pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Built-in Tailscale

Sunbringer includes a built-in Tailscale node on the server (including the desktop app) and in the iOS/Android app. It carries only Sunbringer traffic, so neither the host nor your phone needs a separate Tailscale app or an open LAN port.

#### Share a host

The host's built-in node listens on tailnet TCP port `3773` regardless of the local server port. Browser sign-in registers a new node under your account without requesting tags.

- On **desktop or web**, enable **Settings → Sharing & access → Built-in Tailscale** and follow the sign-in link. Expand **Configure** to set a Headscale HTTPS control server, a custom hostname, or a one-time auth key.
- For a **background service**, run `sunbringer up --tailnet` (or `sunbringer up --tailnet-control-url https://headscale.example.com` for Headscale). Run `sunbringer tailnet status` for the sign-in link and addresses.
- From the **CLI**, run `sunbringer tailnet up` against a running server or `sunbringer serve --tailnet` in the foreground (`--tailnet-control-url`, `--tailnet-hostname`). To sign in without a browser, use `sunbringer tailnet up --auth-key-stdin` or set `SUNBRINGER_TAILNET_AUTH_KEY` at startup. The control server assigns the key's tags. Use `sunbringer tailnet down` to disconnect.

Your tailnet policy must allow clients to reach the host on TCP port `3773`. Create a one-time pairing code on the host in **Settings → Sharing & access**, `sunbringer pair`, or `sunbringer auth pairing create`.

If your first sign-in failed because `tag:sunbringer` was invalid or not permitted, use the new sign-in link after updating. Choose **Retry** or run `sunbringer tailnet up` to request a fresh link after a failure. You can keep the node identity.

If an older version successfully registered this host by requesting `tag:sunbringer`, it keeps requesting the tag to preserve its identity. If your administrator has revoked permission for that tag, ask them to restore it. To register as a new, untagged host instead, choose **Reset node identity** or run `sunbringer tailnet reset`, then sign in again. The address may change.

#### Connect from the mobile app

Update the Sunbringer app on your phone as well as the host. Older mobile versions only look for hosts with `tag:sunbringer`. The iOS and Android apps check that each host in the list runs Sunbringer on TCP port `3773`.

- For **your own machines**, sign in on the host and phone with the same Tailscale or Headscale account in the same tailnet. Leave the host untagged.
- For **access across accounts** in the same tailnet, define `tag:sunbringer` in `tagOwners`, allow access to that tag on TCP port `3773`, and assign it to the host in your admin console or with a pre-tagged one-time auth key. In Tailscale, tagging a node replaces user ownership and changes which access rules apply. See [Tailscale tags](https://tailscale.com/docs/features/tags) or [Headscale tags](https://headscale.net/stable/ref/tags/).

Hosts with only other tags, untagged hosts owned by another account, and shared nodes are not accepted.

1. On the phone, open **Add environment** (or **Add route** on a saved environment). For Headscale, first enable **Use a Headscale server** and enter your control server's HTTPS origin.
2. Turn on **Connect over Tailscale**, follow the sign-in link, and return to Sunbringer. If required, approve the phone in your admin console.
3. Under **On your tailnet**, verify the host name, select it, and enter the one-time Sunbringer pairing code. For a saved environment, pairing adds the Tailscale route to it.

Keep **Connect over Tailscale** on to reconnect automatically. If a host is missing, check its account or `tag:sunbringer` tag, port `3773`, and access policy, then tap **Refresh**. If your tailnet session expires, open **Add environment** to sign in again.

If you reset the host's node identity or switch between personal and tagged access, use **Add route** to pair again with a new code. To disconnect or change control servers on mobile, turn off **Connect over Tailscale**. Each control server keeps a separate node identity on both the host and the phone.

If the host runs the system `tailscaled` daemon instead of the built-in node, keep that machine untagged under your account or assign `tag:sunbringer`, and serve Sunbringer on port `3773`. Run `sunbringer serve --host "$(tailscale ip -4)" --port 3773`, set `SUNBRINGER_HOST` and `SUNBRINGER_PORT=3773` in [`service.env`](./background-service.md#configure-the-service-environment), or use `--lan` / **Network access** on port `3773`.

#### Connect with a standalone Tailscale client

Remote desktop apps and browsers do not include an outbound Tailscale client, and you can also use the standalone Tailscale app on mobile instead of **Connect over Tailscale**. Join the client device to the same tailnet with the system Tailscale client, then open `http://<tailscale-address>:3773` using the host's Tailscale IP or MagicDNS name (shown in **Settings → Sharing & access** or `sunbringer tailnet status`), or add that address in **Settings → Environments → Add environment** (**Add route** for a saved environment) with the one-time pairing code. Saved direct routes reconnect whenever the device's Tailscale client is connected.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

Sunbringer learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). Sunbringer downloads its runtime to `~/.sunbringer/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `sunbringer auth session revoke <id>`.
- If you open the Sunbringer app on the host itself while a server started over SSH uses the host's default Sunbringer home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer Sunbringer version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: Sunbringer lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `SUNBRINGER_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo sunbringer browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the Sunbringer server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `SUNBRINGER_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two Sunbringer machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `sunbringer environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS or Tailscale address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update Sunbringer on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update Sunbringer on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `sunbringer/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `sunbringer auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because Sunbringer can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `sunbringer pair`, `sunbringer auth pairing create`, or `sunbringer auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`). Re-pair with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same Sunbringer home, **Open in** still works locally).

## Troubleshooting

See [Maintenance & diagnostics](./diagnostics.md) for connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
