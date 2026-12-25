import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  detectInstalledProviderClis,
  getProviderCliInstallRecipe,
  installedProviderCliDirectories,
  resolveInstalledProviderCli,
} from "./providerCliInstallRecipe.ts";

describe("provider CLI installation", () => {
  it.effect.each(["linux", "win32"] as const)(
    "finds the MiniMax Code installer launcher in both standard and custom directories on %s",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "mcode-install-" });
        const driver = ProviderDriverKind.make("minimaxCode");
        const recipe = getProviderCliInstallRecipe(driver, platform);
        assert.isNotNull(recipe);
        const windows = platform === "win32";
        for (const override of [undefined, path.join(home, "custom")]) {
          const root = override ?? path.join(home, ".minimax-code");
          const bin = windows ? root : path.join(root, "bin");
          const binary = path.join(bin, windows ? "mcode.CMD" : "mcode");
          const env = {
            HOME: home,
            USERPROFILE: home,
            PATH: path.join(home, "empty"),
            PATHEXT: ".cmd",
            MCODE_INSTALL_DIR: override,
          };
          yield* fs.makeDirectory(bin, { recursive: true });
          yield* fs.writeFileString(binary, "", { mode: 0o755 });
          assert.strictEqual(yield* resolveInstalledProviderCli(recipe, env), binary);
          assert.include(
            yield* detectInstalledProviderClis().pipe(
              Effect.provideService(HostProcess.Environment, env),
            ),
            driver,
          );
        }
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect.each(["linux", "win32"] as const)(
    "discovers a fresh Muse launcher on %s before the server inherits the installer's PATH",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const recipe = getProviderCliInstallRecipe(ProviderDriverKind.make("muse"), platform);
        assert.isNotNull(recipe);
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "provider-cli-install-" });
        const isWindows = platform === "win32";
        const directory = isWindows
          ? path.join(home, "Programs", "muse")
          : path.join(home, ".local", "bin");
        const filename = isWindows ? "muse.CMD" : "muse";
        const binary = path.join(directory, filename);
        const oldPath = path.join(home, "old path");
        const env = {
          HOME: home,
          LOCALAPPDATA: home,
          USERPROFILE: home,
          PATH: oldPath,
          PATHEXT: ".cmd",
        };
        yield* fs.makeDirectory(oldPath);
        assert.isNull(yield* resolveCommandPath("muse", { env }));
        assert.isNull(yield* resolveInstalledProviderCli(recipe, env));

        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(binary, "", { mode: 0o755 });
        assert.strictEqual(yield* resolveInstalledProviderCli(recipe, env), binary);

        const override = path.join(home, "custom install");
        const customBinary = path.join(override, filename);
        yield* fs.makeDirectory(override);
        yield* fs.writeFileString(customBinary, "", { mode: 0o755 });
        assert.strictEqual(
          yield* resolveInstalledProviderCli(recipe, { ...env, MUSE_INSTALL_DIR: override }),
          customBinary,
        );
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect("lists each directory that holds an installed CLI once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "provider-cli-directories-" });
      const env = { HOME: home, PATH: path.join(home, "old path") };
      assert.deepEqual(yield* installedProviderCliDirectories(env), []);

      const localBin = path.join(home, ".local", "bin");
      const openCodeBin = path.join(home, ".opencode", "bin");
      yield* fs.makeDirectory(localBin, { recursive: true });
      yield* fs.makeDirectory(openCodeBin, { recursive: true });
      for (const binary of [
        path.join(localBin, "claude"),
        path.join(localBin, "codex"),
        path.join(openCodeBin, "opencode"),
      ]) {
        yield* fs.writeFileString(binary, "", { mode: 0o755 });
      }
      assert.deepEqual(yield* installedProviderCliDirectories(env), [localBin, openCodeBin]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect.each(["linux", "win32"] as const)(
    "detects Kimi Code outside PATH in its default and overridden install directories on %s",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "kimi-install-" });
        const driver = ProviderDriverKind.make("kimiCode");
        const recipe = getProviderCliInstallRecipe(driver, platform);
        assert.isNotNull(recipe);
        const windows = platform === "win32";
        assert.include(
          recipe.args.at(-1),
          `https://code.kimi.com/kimi-code/install.${windows ? "ps1" : "sh"}`,
        );
        for (const override of [undefined, path.join(home, "custom")]) {
          const bin = path.join(override ?? path.join(home, ".kimi-code"), "bin");
          const executable = path.join(bin, windows ? "kimi.EXE" : "kimi");
          const env = {
            HOME: home,
            USERPROFILE: home,
            PATH: path.join(home, "path"),
            PATHEXT: ".EXE",
            KIMI_INSTALL_DIR: override,
          };
          yield* fs.makeDirectory(bin, { recursive: true });
          yield* fs.writeFileString(executable, "", { mode: 0o755 });
          assert.equal(yield* resolveInstalledProviderCli(recipe, env), executable);
          assert.include(
            yield* detectInstalledProviderClis().pipe(
              Effect.provideService(HostProcess.Environment, env),
            ),
            driver,
          );
          yield* fs.remove(executable);
        }
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(NodeServices.layer),
      ),
  );

  it("only offers the fx installer where its stable release runs", () => {
    const driver = ProviderDriverKind.make("fx");
    assert.isNull(getProviderCliInstallRecipe(driver, "win32", "10.0"));
    assert.isNull(getProviderCliInstallRecipe(driver, "darwin", "23.6.0"));
    assert.isNotNull(getProviderCliInstallRecipe(driver, "darwin", "24.0.0"));
  });
});
