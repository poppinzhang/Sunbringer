# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

## Route traps

- Browser pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).

## Built-in Tailscale

- [`EmbeddedTailnet`](../../apps/server/src/tailnet/EmbeddedTailnet.ts) supervises an isolated Go
  `tsnet` sidecar ([`native/tailnet-node/`](../../native/tailnet-node/proxy.go)) that listens on
  tailnet TCP `:3773`. It proxies only to a validated `127.0.0.1` / `[::1]` HTTP target, so the
  local server needs neither a non-loopback bind nor a fixed host port. Preserve `Host`, or mobile
  DPoP proofs signed against its loopback proxy origin stop verifying. Strip client-supplied
  forwarding headers and set `X-Forwarded-For` to the tailnet peer, so
  [loopback proxy attribution](../../apps/server/src/auth/utils.ts) records that address.
- Opening `loginUrl` claims the node into whichever tailnet completes login first, so
  `server.getEmbeddedTailnetStatus` and `server.subscribeEmbeddedTailnet` redact it unless the caller
  holds `access:write`. One-time `authKey` values travel only over the sidecar's `stdin` and are
  never persisted or logged.
