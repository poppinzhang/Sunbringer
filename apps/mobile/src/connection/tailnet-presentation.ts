import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { tailnetPresentationIssuer } from "./tailnet-listeners";

// Resolve on the route that will actually receive the request. Callers can hold a
// relative mint across a reconnect, and browser-tab PDFs arrive outside the mint.
export function presentationAssetUrl(base: string, relative: string): string | null {
  const resolved = resolveAssetUrl(base, relative);
  return resolved === null ? null : presentResolvedAsset(resolved);
}

export function presentResolvedAsset(resolved: string) {
  const issue = tailnetPresentationIssuer(resolved);
  if (!issue) return resolved;
  const url = new URL(resolved);
  const match = /^\/api\/assets\/([\w.-]+)\/(.+)$/.exec(url.pathname);
  if (!match) return null;
  const alias = issue("/api/assets", match[1]!);
  // The client needs the file name and fragment. A browser-tab URL may also carry
  // credentials in user info or a query that the signed asset does not need.
  return alias === null ? null : url.origin + alias + "/" + match[2] + url.hash;
}

export function presentationPdfUrl(raw: string, base: string | null): string | null {
  const url = previewPdfAssetUrl(raw, base);
  return url === null ? null : presentResolvedAsset(url);
}

export function presentationHubAccess(access: DeviceHubAccess): DeviceHubAccess | null {
  const issue = tailnetPresentationIssuer(access.httpBase);
  if (!issue) return access;
  const url = new URL(access.httpBase);
  const { wsTicket, ...query } = access.query;
  const alias = wsTicket && issue(url.pathname, wsTicket);
  if (!alias) return null;
  url.pathname = alias;
  return {
    httpBase: url.href,
    wsBase: url.href.replace(/^http/, "ws"),
    query,
    credentials: false,
  };
}

export function resolvePresentationHubAccess(input: Parameters<typeof resolveDeviceHubAccess>[0]) {
  return resolveDeviceHubAccess(input).pipe(
    Effect.map(presentationHubAccess),
    Effect.filterOrFail(
      (access) => access !== null,
      () =>
        new ConnectionTransientError({
          reason: "endpoint-unavailable",
          hop: "device",
          ...translatableDetail(msg("Reconnect to the environment and try again.")),
        }),
    ),
  );
}

export function presentationTunnelUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const issue = tailnetPresentationIssuer(raw);
  if (!issue) return raw;
  const url = new URL(raw);
  const ticket = url.searchParams.get("wsTicket");
  const alias = ticket && issue("/api/preview/tunnel", ticket);
  if (!alias) return null;
  return url.origin + alias;
}
