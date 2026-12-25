import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { T } from "gt-react";

/** What turning on usage access lets T3 Code read for this agent. Keep in step with its usage reader. */
export function UsageAccessReads({ driver }: { readonly driver: ProviderDriverKind }) {
  switch (driver) {
    case "claudeAgent":
      return (
        <T>
          Reads its session history, and its sign-in to match limits to your account and ask
          Anthropic for your reset credits.
        </T>
      );
    case "opencode":
      return <T>Reads its usage database, and its Go key to ask OpenCode for your Go limits.</T>;
    case "antigravity":
      return <T>Reads its conversation history, and its sign-in to ask Google for your limits.</T>;
    case "kimiCode":
      return <T>Uses your Kimi Code sign-in to read your remaining quota.</T>;
    case "minimaxCode":
      return <T>Uses your MiniMax sign-in or M Plan API key to read your remaining quota.</T>;
    case "cursor":
      return (
        <T>Asks Grok Build for your account's usage, using the API key you gave Sunbringer.</T>
      );
    default:
      return <T>Reads its session history.</T>;
  }
}
