/**
 * Pure rules shared with the `sunbringer-tailnet` sidecar (`native/tailnet-node/node.go`). They
 * must match it exactly: the sidecar keys each control server's node identity by the sha256 of
 * the normalized URL, and `reset` deletes that directory by the same name.
 *
 * @module tailnet/controlUrl
 */
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

/** Tailscale's own control plane; Go's `ipn.DefaultControlURL`. */
export const TAILSCALE_DEFAULT_CONTROL_URL = "https://controlplane.tailscale.com";

// Go's `ipn.IsLoginServerSynonym`.
const LOGIN_SERVER_SYNONYMS = new Set([
  "https://login.tailscale.com",
  "https://controlplane.tailscale.com",
]);

const INVALID_ORIGIN =
  "The control server must be an HTTPS origin, such as https://headscale.example.com.";

const normalizeIpHost = (hostname: string): string => {
  // WHATWG URL formats IPv4-mapped IPv6 as two hex groups (`[::ffff:c000:201]`);
  // Go's `netip.ParseAddr().String()` emits dotted-quad (`[::ffff:192.0.2.1]`).
  const v4Mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
  if (v4Mapped !== null) {
    const hi = Number.parseInt(v4Mapped[1]!, 16);
    const lo = Number.parseInt(v4Mapped[2]!, 16);
    return `[::ffff:${String(hi >> 8)}.${String(hi & 0xff)}.${String(lo >> 8)}.${String(lo & 0xff)}]`;
  }
  return hostname;
};

/**
 * Empty is Tailscale's control plane. Anything else must be an `https://` origin with no user
 * info, path, query, or fragment. Succeeds with the canonical URL the sidecar hashes.
 */
export function normalizeEmbeddedTailnetControlUrl(raw: string): Result.Result<string, string> {
  const trimmed = raw.trim();
  if (trimmed === "") return Result.succeed(TAILSCALE_DEFAULT_CONTROL_URL);
  // WHATWG URL accepts `https:host`, strips tabs/newlines, and rewrites backslashes, which Go rejects.
  if (!/^https:\/\//i.test(trimmed) || /[\u0000-\u001f\u007f\s?#\\@]/.test(trimmed)) {
    return Result.fail(INVALID_ORIGIN);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return Result.fail(INVALID_ORIGIN);
  }
  if (url.protocol !== "https:" || url.hostname === "" || url.pathname !== "/") {
    return Result.fail(INVALID_ORIGIN);
  }
  if (url.port === "0") return Result.fail("The control server port is invalid.");
  // URL already lowercases, punycodes, and drops :443; Go also drops a single trailing dot.
  const stripped = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  if (
    stripped === "" ||
    stripped.startsWith(".") ||
    stripped.endsWith(".") ||
    stripped.includes("..") ||
    /[%]/.test(stripped)
  ) {
    return Result.fail("The control server host is invalid.");
  }
  const hostname = normalizeIpHost(stripped);
  const control = `https://${hostname}${url.port === "" ? "" : `:${url.port}`}`;
  return Result.succeed(
    LOGIN_SERVER_SYNONYMS.has(control) ? TAILSCALE_DEFAULT_CONTROL_URL : control,
  );
}

/** What settings and status show: empty for Tailscale, otherwise the canonical origin. */
export const publicEmbeddedTailnetControlUrl = (normalized: string) =>
  normalized === TAILSCALE_DEFAULT_CONTROL_URL ? "" : normalized;

/** Go's `sanitizeHostname`: a DNS label of lowercase letters, digits, and single dashes. */
export function sanitizeEmbeddedTailnetHostname(raw: string): string {
  let name = "";
  for (const char of raw.toLowerCase()) {
    if ((char >= "a" && char <= "z") || (char >= "0" && char <= "9")) {
      name += char;
    } else if (name.length > 0 && !name.endsWith("-")) {
      name += "-";
    }
  }
  name = name.slice(0, 63).replace(/^-+|-+$/g, "");
  return name === "" ? "sunbringer" : name;
}

/** The node's identity for one control server, named as the sidecar names it. */
export const embeddedTailnetIdentityDir = Effect.fn("tailnet.embeddedTailnetIdentityDir")(
  function* (tailnetStateDir: string, normalizedControlUrl: string) {
    const digest = yield* Digest.Digest;
    const path = yield* Path.Path;
    const hash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(normalizedControlUrl),
    );
    return path.join(tailnetStateDir, Hex.encode(hash));
  },
);
