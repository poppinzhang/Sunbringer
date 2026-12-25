import type {
  EmbeddedTailnetConfigureInput,
  EmbeddedTailnetStatus,
} from "@t3tools/contracts/tailnet";
import { formatHostForUrl } from "@t3tools/shared/hostClassification";
import { parseUrl } from "@t3tools/shared/url";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export const HEADSCALE_CONTROL_URL_EXAMPLE = "https://headscale.example.com";

export interface EmbeddedTailnetFormValues {
  readonly useCustomControl: boolean;
  readonly controlUrl: string;
  readonly hostname: string;
  readonly authKey: string;
}

export type EmbeddedTailnetConfigValidation =
  | { readonly ok: true; readonly input: EmbeddedTailnetConfigureInput }
  | { readonly ok: false; readonly reason: "missingControlUrl" | "invalidControlUrl" };

export type EmbeddedTailnetStatusTone = "success" | "warning" | "error" | "muted";

const normalizeIpHost = (hostname: string): string => {
  const v4Mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
  if (v4Mapped !== null) {
    const hi = Number.parseInt(v4Mapped[1]!, 16);
    const lo = Number.parseInt(v4Mapped[2]!, 16);
    return `[::ffff:${String(hi >> 8)}.${String(hi & 0xff)}.${String(lo >> 8)}.${String(lo & 0xff)}]`;
  }
  return hostname;
};

/**
 * Normalizes a Headscale control URL: empty stays empty (default Tailscale control plane),
 * a bare hostname gets `https://`, and only plain `https://host[:port]` origins are accepted.
 */
export function normalizeTailnetControlUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (/[\u0000-\u001f\u007f\s]/u.test(trimmed)) return null;
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (!/^https:\/\/[^/@?#\\\s]+\/?$/i.test(candidate)) return null;
  const url = parseUrl(candidate);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.port === "0"
  ) {
    return null;
  }
  const stripped = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  if (
    stripped.length === 0 ||
    stripped.startsWith(".") ||
    stripped.endsWith(".") ||
    stripped.includes("..") ||
    /[%]/u.test(stripped)
  ) {
    return null;
  }
  const hostname = normalizeIpHost(stripped);
  return `https://${hostname}${url.port === "" ? "" : `:${url.port}`}`;
}

/** Accepts only strict HTTPS login URLs with a valid hostname and no embedded credentials. */
export function isSafeTailnetLoginUrl(url: string | undefined): url is string {
  if (typeof url !== "string" || url.length === 0) return false;
  if (/[\s\u0000-\u001f\u007f]/u.test(url) || !/^https:\/\/[^/@?#\\\s]+(?:[/?#]|$)/i.test(url)) {
    return false;
  }
  const parsed = parseUrl(url);
  return (
    parsed !== null &&
    parsed.protocol === "https:" &&
    parsed.hostname.replace(/\.+$/u, "").length > 0 &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port !== "0"
  );
}

/** Mirrors `sanitizeHostname` in `native/tailnet-node/node.go`. */
export function sanitizeTailnetHostnamePreview(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let result = "";
  for (const ch of trimmed.toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      result += ch;
    } else if (result.length > 0 && !result.endsWith("-")) {
      result += "-";
    }
  }
  const truncated = result.slice(0, 63).replace(/^-+|-+$/gu, "");
  return truncated.length > 0 ? truncated : "sunbringer";
}

function primaryTailnetIp(tailscaleIps: ReadonlyArray<string>): string | null {
  const ipv4 = tailscaleIps.find((ip) => /^\d+\.\d+\.\d+\.\d+$/u.test(ip));
  return ipv4 ?? tailscaleIps[0] ?? null;
}

export function embeddedTailnetDirectUrl(status: EmbeddedTailnetStatus): string | null {
  const host = primaryTailnetIp(status.tailscaleIps) ?? status.magicDnsName;
  return host ? `http://${formatHostForUrl(host)}:${status.port}` : null;
}

export function embeddedTailnetDiscoveryMode(status: EmbeddedTailnetStatus) {
  if (status.tagged) return "serviceTag";
  return status.tags.length === 0 ? "sameAccount" : "needsServiceTag";
}

function formatRunningEmbeddedTailnetSummary(
  status: Pick<EmbeddedTailnetStatus, "magicDnsName" | "tailscaleIps" | "hostname" | "port">,
  resolve: MessageResolver = mSource,
): string {
  const ip = primaryTailnetIp(status.tailscaleIps);
  const port = String(status.port);
  if (status.magicDnsName && ip) {
    return `${status.magicDnsName} · ${ip}`;
  }
  if (status.magicDnsName) {
    return resolve(msg`${{ host: status.magicDnsName }} · port ${{ port }}`);
  }
  if (status.hostname && ip) {
    return resolve(msg`${{ hostname: status.hostname }} · ${{ ip }} · port ${{ port }}`);
  }
  if (ip) {
    return resolve(msg`${{ ip }} · port ${{ port }}`);
  }
  if (status.hostname) {
    return resolve(msg`${{ hostname: status.hostname }} · port ${{ port }}`);
  }
  return resolve(msg`Connected on port ${{ port }}.`);
}

export function embeddedTailnetStatusDescription(
  status: EmbeddedTailnetStatus | null,
  resolve: MessageResolver = mSource,
): string {
  if (status === null) {
    return resolve(msg("Loading built-in Tailscale status…"));
  }
  switch (status.phase) {
    case "disabled":
      return resolve(
        msg(
          "Join a Tailscale or Headscale tailnet directly from this server without a separate VPN app.",
        ),
      );
    case "starting":
      return resolve(msg("Starting built-in Tailscale node…"));
    case "needsLogin":
      return resolve(msg("Sign in in your browser to register this server on your tailnet."));
    case "needsApproval":
      return resolve(msg("Waiting for a tailnet administrator to approve this server."));
    case "running":
      return formatRunningEmbeddedTailnetSummary(status, resolve);
    case "unavailable":
      return resolve(msg("Built-in Tailscale binary is not installed on this server."));
    case "error":
      return status.error ?? resolve(msg("Built-in Tailscale node encountered an error."));
    case "stopped":
      return status.error ?? resolve(msg("Built-in Tailscale node is stopped."));
  }
}

export function embeddedTailnetStatusTone(
  status: EmbeddedTailnetStatus | null,
): EmbeddedTailnetStatusTone {
  if (status === null) return "muted";
  switch (status.phase) {
    case "running":
      return "success";
    case "starting":
    case "needsLogin":
    case "needsApproval":
      return "warning";
    case "error":
    case "unavailable":
      return "error";
    case "disabled":
    case "stopped":
      return "muted";
  }
}

export function hasEmbeddedTailnetEnrollment(status: EmbeddedTailnetStatus | null): boolean {
  if (status === null) return false;
  return (
    status.enabled ||
    (status.phase !== "disabled" && status.phase !== "unavailable") ||
    status.magicDnsName !== undefined ||
    status.tailscaleIps.length > 0 ||
    status.tailnetName !== undefined
  );
}

export function buildEmbeddedTailnetConfigureInput(params: {
  readonly enabled: boolean;
  readonly form: EmbeddedTailnetFormValues;
  readonly omitControlUrl?: boolean;
  readonly omitHostname?: boolean;
}): EmbeddedTailnetConfigValidation {
  const controlUrl = params.omitControlUrl
    ? undefined
    : params.form.useCustomControl
      ? normalizeTailnetControlUrl(params.form.controlUrl)
      : "";
  if (!params.omitControlUrl && params.form.useCustomControl) {
    if (controlUrl === "") {
      return { ok: false, reason: "missingControlUrl" };
    }
    if (controlUrl === null) {
      return { ok: false, reason: "invalidControlUrl" };
    }
  }
  const hostname = params.form.hostname.trim();
  const authKey = params.form.authKey.trim();
  return {
    ok: true,
    input: {
      enabled: params.enabled,
      ...(params.omitControlUrl ? {} : { controlUrl: controlUrl ?? "" }),
      ...(params.omitHostname ? {} : { hostname }),
      ...(authKey.length > 0 ? { authKey } : {}),
    },
  };
}

export function isEmbeddedTailnetFormDirty(params: {
  readonly baseControlUrl: string;
  readonly baseHostname: string;
  readonly form: EmbeddedTailnetFormValues;
}): boolean {
  const baseControl = params.baseControlUrl.trim();
  const baseUseCustomControl = baseControl.length > 0;
  if (params.form.useCustomControl !== baseUseCustomControl) return true;
  if (params.form.useCustomControl && params.form.controlUrl.trim() !== baseControl) return true;
  if (params.form.hostname.trim() !== params.baseHostname.trim()) return true;
  return params.form.authKey.trim().length > 0;
}
