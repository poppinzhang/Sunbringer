import { parseUrl } from "@t3tools/shared/url";

export function normalizeTailnetControlOrigin(input: string): string | null {
  const trimmed = input.trim();
  if (!/^https:\/\/[^/@?#\\\s]+\/?$/i.test(trimmed)) return null;
  const url = parseUrl(trimmed);
  return url?.hostname && url.port !== "0" ? url.origin : null;
}
