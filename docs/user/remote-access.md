# Remote access

On the host, [install and sign in to an agent](./install.md#providers) and keep the computer awake. Install the [mobile app](./install.md#mobile-app), use a browser or open Sunbringer on another desktop.

Rename a host in **Settings → Environments** or run `sunbringer environment name "Studio"` on it. Devices follow that name unless they have their own alias. `sunbringer environment name --reset` restores the machine name.

Keep the desktop app open or install the [background service](./background-service.md) for unattended use. On Windows and Linux with a system tray, **Settings → Labs → Keep running in tray** lets you close the last window.

## Pair over a LAN or private network

Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

1. On desktop enable **Settings → Sharing & access → Network access**, restart and create a one-time pairing link. On a CLI host use `sunbringer up --lan` or `sunbringer serve --lan` in the foreground, then `sunbringer pair`.
2. On the phone add an environment and choose **Scan QR code** or paste the link, then connect. On a computer open the pairing URL. A page served over HTTPS can't reach a plain HTTP host, so open the direct URL.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

Desktop and mobile prefer direct LAN or Tailscale routes when reachable. **An automatic LAN route can use unencrypted HTTP.** On untrusted networks, turn off desktop **Network access** or [bind the background service to loopback](./background-service.md#local-network-and-tailscale-access).

On a trusted network, allow Sunbringer through Windows Firewall if prompted. In **Settings → Environments**, use **Add route** or reorder routes. Sunbringer reconnects over the route that worked last, then moves to a higher-priority one once it is connected.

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

Choose **Settings → Environments → Add environment → SSH** and enter a host or SSH alias. For Duo or 2FA on macOS/Linux enable SSH `ControlMaster` and connect from a terminal first.

- On Linux x64/arm64 or Apple silicon macOS, the host downloads its runtime using `curl` or `wget` and `tar`. Without internet, preinstall the exact `sunbringer` version requested on the host's `PATH` or use a previously cached matching release. Check `ssh user@host 'sh -lc "sunbringer --version; command -v claude codex"'`.
- Opening desktop on the host can replace the SSH server using the same Sunbringer home and interrupt work. Revoke sessions under **Sharing & access**.

## Browser on a remote environment

On desktop use **Servers** or **Forwarded ports** in the command palette to forward a remote port to localhost. On mobile long-press a localhost link or choose **Open on this device**. Turning off **Settings → Sharing & access → Preview tunnel** on the host disables both. Streamed tabs still work.

### Browser host setup

The first streamed tab downloads about 120 MB of Chromium. On minimal Linux or Ubuntu 23.10+, run `sudo sunbringer browser setup` once to install libraries, fonts and the sandbox profile. Run Sunbringer itself as a regular user.

## Link another environment

To let agents work across machines, open **Settings → Environments → Linked environments → Link** on the source. Select the target and access level. Links are one-way unless you choose **Also link … back**. They don't chain and expire after 30 idle days.

The link and thread permissions both limit access. Below Full access, agents can modify only threads they start and skip project setup scripts. Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

### Continue a thread on another machine

Update both machines. Finish or stop subagents. On an idle thread choose **Continue on another machine** from the menu (long-press on mobile), select the destination and confirm. Choose **Add project and move** to clone a missing project.

The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.

- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. Check the report for leftover work and `sunbringer/moved/…` branches. If limited by the link, open the destination and choose **Make it a normal thread** to lift those restrictions.

## Manage or revoke access

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

Use `sunbringer pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. Re-pair to change them.

For remote-only desktop use, disable **Settings → Environments → Local environment**.
