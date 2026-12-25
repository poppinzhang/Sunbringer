import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { quoteCliBinary } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPaths, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { refreshWindowsPath } from "../os-jank.ts";
import {
  getProviderCliInstallRecipe,
  resolveInstalledProviderCli,
} from "./providerCliInstallRecipe.ts";

export function withHostCliInstallation<
  Config extends {
    readonly binaryPath: string;
    readonly setupMode?: string;
    readonly serverUrl?: string;
  },
  R,
  UsageR,
>(
  driver: ProviderDriver<Config, R, UsageR>,
): ProviderDriver<
  Config,
  R | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path,
  UsageR
> {
  return {
    ...driver,
    create: Effect.fn("HostCliDriver.create")(function* (input) {
      const platform = yield* HostProcess.Platform;
      const recipe = getProviderCliInstallRecipe(
        driver.driverKind,
        platform,
        yield* HostProcess.KernelRelease,
      );
      if (
        !input.enabled ||
        !recipe ||
        input.config.binaryPath !== recipe.binaryName ||
        input.config.setupMode === "managed" ||
        input.config.serverUrl
      ) {
        return yield* driver.create(input);
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const hostEnv = stripAppImageRuntimeEnv(yield* HostProcess.Environment);
      const instanceEnvironment = mergeProviderInstanceEnvironment(input.environment, hostEnv);
      const fallbackExecutable = resolveInstalledProviderCli(recipe, hostEnv).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const fromPath = instanceEnvironment.pipe(
        Effect.flatMap((env) => resolveCommandPaths(recipe.binaryName, { env, until: () => true })),
        Effect.map((paths) => paths[0]),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      // Keep command names on PATH dynamic. A desktop host may never inherit the directory an
      // installer adds to a shell profile, so pass the fallback path to every driver operation.
      const fallback = (yield* fromPath) ? null : yield* fallbackExecutable;
      const instance = yield* driver.create(
        fallback ? { ...input, config: { ...input.config, binaryPath: fallback } } : input,
      );
      const { snapshot } = instance;
      // The user's shell misses that directory too, so a command the status tells them to run
      // (`claude auth login`) has to name the path.
      const nameFallback = (status: ServerProvider): ServerProvider => {
        if (!fallback) return status;
        const command = quoteCliBinary(fallback, platform === "win32");
        return {
          ...status,
          executablePath: fallback,
          ...(status.message
            ? {
                message: status.message.replaceAll(`\`${recipe.binaryName} `, `\`${command} `),
              }
            : {}),
        };
      };
      const withSetup = (status: ServerProvider): ServerProvider =>
        !status.installed && status.status === "error"
          ? {
              ...status,
              setup: { canAuthenticate: false, ...status.setup, canInstall: true },
            }
          : nameFallback(status);
      const fail = (detail: string) =>
        new ProviderSetupError({ instanceId: input.instanceId, operation: "install", detail });
      const run = Effect.fn("HostCliDriver.run")(function* (
        executable: string,
        args: ReadonlyArray<string>,
        environment: NodeJS.ProcessEnv,
      ) {
        const command = yield* resolveSpawnCommand(executable, args, { env: environment });
        return yield* spawner
          .exitCode(
            ChildProcess.make(command.command, command.args, {
              shell: command.shell,
              env: environment,
              extendEnv: false,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              forceKillAfter: "5 seconds",
            }),
          )
          .pipe(Effect.mapError(() => fail(`Could not start ${executable} on the server.`)));
      });
      const installCli = Effect.gen(function* () {
        const findExecutable = fromPath.pipe(
          Effect.filterOrElse(
            (found): found is string => found !== undefined,
            () => fallbackExecutable,
          ),
        );
        // A second account or an external installer may have finished since the last health check.
        let executable = yield* findExecutable;
        if (!executable) {
          const exitCode = yield* run(recipe.executable, recipe.args, hostEnv).pipe(
            Effect.timeoutOrElse({
              duration: "10 minutes",
              orElse: () =>
                Effect.fail(
                  fail(
                    "The official installer timed out. Check the server's network connection and try again.",
                  ),
                ),
            }),
          );
          if (Number(exitCode) !== 0)
            return yield* fail(
              `The official installer exited with code ${exitCode}. Check the server's network connection and installation permissions, then try again.`,
            );
          yield* refreshWindowsPath();
          executable = yield* findExecutable;
        }
        if (!executable)
          return yield* fail(
            `The installer finished, but the ${recipe.binaryName} executable could not be found on the server.`,
          );
        const versionExit = yield* run(executable, ["--version"], yield* instanceEnvironment).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () =>
              Effect.fail(fail("The installed CLI timed out during its version check.")),
          }),
        );
        if (Number(versionExit) !== 0)
          return yield* fail(
            `The installed CLI failed its version check (exit code ${versionExit}). Check its installation on the server.`,
          );
      });
      return {
        ...instance,
        installCli,
        snapshot: {
          ...snapshot,
          getSnapshot: snapshot.getSnapshot.pipe(Effect.map(withSetup)),
          refresh: snapshot.refresh.pipe(Effect.map(withSetup)),
          streamChanges: snapshot.streamChanges.pipe(Stream.map(withSetup)),
        },
      };
    }),
  };
}
