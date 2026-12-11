import { parseUrl } from "@t3tools/shared/url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";

import { ConnectionBlockedError, type ConnectionAttemptError } from "./model.ts";

const domain = "sunbringer-tailnet.invalid";
const routeIdPattern = /^[a-z2-7]{52}$/;

export function tailnetRouteOrigin(routeId: string): string {
  if (!routeIdPattern.test(routeId)) throw new Error("Invalid embedded tailnet route ID.");
  return `https://${routeId}.${domain}`;
}

export function isEmbeddedTailnetHostname(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  return host === domain || host.endsWith(`.${domain}`);
}

function embeddedTailnetURL(value: string | null) {
  const url = value ? parseUrl(value) : null;
  return url && isEmbeddedTailnetHostname(url.hostname) ? url : null;
}

export function isEmbeddedTailnetOrigin(value: string | null): boolean {
  return embeddedTailnetURL(value) !== null;
}

type OpenRoute = (routeId: string) => Effect.Effect<string, ConnectionAttemptError>;

export const OpenTailnetRoute = Context.Reference<OpenRoute>(
  "@t3tools/client-runtime/connection/OpenTailnetRoute",
  {
    defaultValue: () => () =>
      Effect.fail(
        new ConnectionBlockedError({
          reason: "unsupported",
          ...translatableDetail(msg("Client not supported")),
        }),
      ),
  },
);

// Resolve once per preparation so descriptor verification, DPoP and native consumers all use
// the same listener. Only the logical origin belongs in the catalog.
export function resolveConnectionHttpBaseUrl(
  baseUrl: string,
  open: OpenRoute,
): Effect.Effect<string, ConnectionAttemptError> {
  const url = embeddedTailnetURL(baseUrl);
  if (url === null) return Effect.succeed(baseUrl);
  const routeId = url.hostname.split(".")[0]!;
  if (!routeIdPattern.test(routeId) || url.href !== `${tailnetRouteOrigin(routeId)}/`) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("The environment URL is invalid.")),
      }),
    );
  }
  return open(routeId);
}
