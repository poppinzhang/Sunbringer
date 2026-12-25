import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { printJson } from "./thread.ts";

const mcpUrlCommand = Command.make("url", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the URL as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Print the MCP URL of the running server on this machine."),
  Command.withHandler(
    Effect.fn("cli.mcp.url")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, "None"),
      );
      if (Option.isNone(running)) {
        return yield* new CliError.UserError({
          cause: "server-not-running",
          userMessage: `No running Sunbringer server uses ${config.baseDir}. Start Sunbringer, then retry.`,
        });
      }
      const local = URL.parse(running.value.origin);
      if (
        !local ||
        (local.protocol !== "https:" &&
          !(local.protocol === "http:" && isLocalLoopbackHost(local.hostname)))
      ) {
        return yield* new CliError.UserError({
          cause: "no-mcp-url",
          userMessage:
            "MCP sign-in requires HTTPS or localhost. Use an HTTPS reverse proxy or a local connection.",
        });
      }
      const client = yield* HttpApiClient.group(EnvironmentHttpApi, {
        group: "metadata",
        httpClient: yield* HttpClient.HttpClient,
        baseUrl: local.origin,
      });
      yield* client.descriptor().pipe(
        Effect.timeout("5 seconds"),
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              cause,
              userMessage: "Could not reach the running Sunbringer server.",
            }),
        ),
      );
      if (isLocalLoopbackHost(local.hostname)) {
        yield* Console.error("Only agents on this machine can reach this URL.");
      }
      const url = `${local.origin}/mcp`;
      yield* flags.json ? printJson({ url }) : Console.log(url);
    }),
  ),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Connect outside agents to this environment over MCP."),
  Command.withSubcommands([mcpUrlCommand]),
);
