import { parseUrl } from "@t3tools/shared/url";
import { msg } from "gt-react-native";
import { translatableError } from "@t3tools/client-runtime/errors";

type PresentationIssuer = (origin: string, scope: string, ticket: string) => string;

// Keep issued origins recognizable even after suspension, replacement, or disable.
const issued = new Map<string, PresentationIssuer | undefined>();
const active = new Map<
  string,
  { transfers: AbortController; owns?: (origin: string) => boolean }
>();
let backgrounded = false;

function unavailable(): Error {
  return translatableError(msg("Reconnect to the environment and try again."));
}

export function recordTailnetListener(
  origin: string,
  owns?: (origin: string) => boolean,
  issuePresentation?: PresentationIssuer,
): void {
  issued.set(origin, issuePresentation);
  if (backgrounded || (owns && !owns(origin))) throw unavailable();
  if (!active.has(origin)) active.set(origin, { transfers: new AbortController(), owns });
}

export function retireTailnetListeners(): void {
  for (const entry of active.values()) entry.transfers.abort();
  active.clear();
}

export function suspendTailnetListeners(): void {
  backgrounded = true;
  for (const entry of active.values()) entry.transfers.abort();
}

export function resumeTailnetListeners(): void {
  backgrounded = false;
  for (const [origin, entry] of active) {
    if (entry.owns?.(origin)) entry.transfers = new AbortController();
    else active.delete(origin);
  }
}

export function shareableEnvironmentBaseUrl(baseUrl: string): string | null {
  return tailnetListenerOrigin(baseUrl) ? null : baseUrl;
}

export function tailnetListenerOrigin(url: string): string | null {
  if (issued.size === 0) return null;
  const parsed = parseUrl(url);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "ws:")) return null;
  const origin = `http://${parsed.host}`;
  return issued.has(origin) ? origin : null;
}

export function tailnetPresentationIssuer(url: string) {
  const origin = tailnetListenerOrigin(url);
  const issue = origin === null ? undefined : issued.get(origin);
  if (!issue || origin === null) return undefined;
  return (scope: string, ticket: string) => {
    try {
      return !backgrounded && active.has(origin) ? issue(origin, scope, ticket) || null : null;
    } catch {
      return null;
    }
  };
}

export function checkTailnetListener(url: string): boolean {
  return tailnetTransferSignal(url) !== undefined;
}

export function tailnetTransferSignal(url: string): AbortSignal | undefined {
  const origin = tailnetListenerOrigin(url);
  if (origin === null) return undefined;
  const entry = active.get(origin);
  if (!entry || backgrounded) throw unavailable();
  if (entry.owns && !entry.owns(origin)) {
    entry.transfers.abort();
    active.delete(origin);
    throw unavailable();
  }
  return entry.transfers.signal;
}

export async function withTailnetTransfer<T>(
  url: string,
  signal: AbortSignal | null | undefined,
  transfer: (signal: AbortSignal | undefined, embedded: boolean) => Promise<T>,
): Promise<T> {
  const lifetime = tailnetTransferSignal(url);
  if (!lifetime || !signal) return transfer(lifetime ?? signal ?? undefined, !!lifetime);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  lifetime.addEventListener("abort", cancel);
  signal.addEventListener("abort", cancel);
  if (signal.aborted || lifetime.aborted) cancel();
  try {
    return await transfer(controller.signal, true);
  } finally {
    lifetime.removeEventListener("abort", cancel);
    signal.removeEventListener("abort", cancel);
  }
}
