import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings, CodexSettings, type ServerSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { quoteCliBinary } from "@t3tools/shared/cliArgs";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  const quoted = quoteCliBinary(binaryPath, platform === "windows");
  // Without a known shell, only a path that needs no quoting is safe to type.
  return platform === "unknown" && quoted !== binaryPath ? fallback : quoted;
}

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (isProviderCheckPending(provider)) return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") return "ready";
  return "attention";
}

/** The terminal sign-in command for Claude Code and Codex; other agents have none. */
export function resolveOnboardingProviderLoginCommand(
  provider: ServerProvider,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  const instance = settings.providerInstances[provider.instanceId];
  // The server runs the default command from its install directory when PATH lacks it.
  const binary = (configured: string, name: string) =>
    quoteProviderBinary(
      configured === name ? (provider.executablePath ?? name) : configured,
      name,
      platform,
    );

  if (provider.driver === "claudeAgent") {
    const config = decodeClaudeSettings(instance?.config ?? {});
    const configured = Option.isSome(config) ? config.value.binaryPath : "claude";
    return `${binary(configured, "claude")} auth login`;
  }

  if (provider.driver === "codex") {
    const config = decodeCodexSettings(instance?.config ?? {});
    const configured = Option.isSome(config) ? config.value.binaryPath : "codex";
    return `${binary(configured, "codex")} login`;
  }

  return null;
}
