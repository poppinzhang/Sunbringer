# Connection runtime

- Only the [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) retries transport.
  Connect a better route before replacing a live one. Probe first on network changes.
  After suspension a socket can die silently, so a slow probe may race a replacement.
- Phone timers can stop at backgrounding. Send urgent updates on AppState changes.
  Suspend retries unless [background work](../../packages/client-runtime/src/connection/backgroundUse.ts)
  still needs the host.
- Keep connection health separate from subscription freshness. HTTP renewal failures and
  in-flight uploads are independent of sockets. Restore subscriptions on reconnect.
  Never replay mutations automatically.
- Disconnect preserves drafts, credentials and caches. Explicit removal clears them.
- Exclude connecting or retrying `alwaysOn: false` machines from fleet waits when another host
  can connect. Keep explicit opens and blocked connections visible.
  Missing means always on for waits. Automatic downloads require explicit true.

## Embedded Tailscale on mobile

Mobile saves an embedded Tailscale route under a stable logical origin. Its loopback port can
change across launches or after iOS reclaims a suspended app's listener. Pairing and reconnect
resolve that origin before signing DPoP proofs, so HTTP and WebSocket requests use the host the server sees.
The native node checks the tagged peer and environment descriptor on each new upstream connection.
The credential stays on the paired route even when the server advertises other reachable addresses.
Apple describes when a suspended app can lose a socket in [TN2277](https://developer.apple.com/library/archive/technotes/tn2277/_index.html).

A native player, thumbnail, or WebView can retry while JavaScript is suspended and that port is gone.
Hand those consumers a
[binding-local presentation URL](../../apps/mobile/src/connection/tailnet-presentation.ts).
Only the verified proxy connection receives the upstream credential. This includes the WebSocket
that supplies frames to browser picture-in-picture.

## Replay and retention

Shell snapshots omit threads. Archive also emits `thread.removed`. Verify deletion before
destroying data or worktrees. Send ancestors before children or replace the chain with a snapshot.

Commit applied state, sequence and `eventLogId` together. Restores reuse sequence numbers.
Prevent cancelled or older scopes from overwriting newer data.

A subscription keeps a provider alive. [Background reads](../../packages/client-runtime/src/state/environmentThreads.ts)
use bounded HTTP. Skip active readers, wait for pending saves and check freshness at write time.
Preserve loaded history when refreshing the latest page.
