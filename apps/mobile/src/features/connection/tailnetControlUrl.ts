import { normalizeTailnetControlOrigin } from "../../connection/tailnet-control-url";

/**
 * The Headscale address as the form accepts it typed: a bare host gets https, and anything else
 * must already be the https address the node signs in to. Null when it is not one.
 */
export function normalizeTailnetControlUrl(input: string): string | null {
  const trimmed = input.trim();
  return normalizeTailnetControlOrigin(
    /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
  );
}
