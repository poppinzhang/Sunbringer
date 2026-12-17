import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import * as ServerConfig from "../config.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";

const decodeCargoPackage = Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }));

describe("ResourceMonitorBinary", () => {
  it.effect("resolves an executable override on an unsupported platform", () =>
    Effect.gen(function* () {
      // NTFS has no POSIX execute bits. Neither platform ships an ia32 binary.
      const platform = (yield* HostProcess.Platform) === "win32" ? "win32" : "freebsd";
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "sunbringer-resource-monitor-binary-",
      });
      const binaryPath = `${baseDir}/custom-resource-monitor`;
      yield* fileSystem.writeFileString(binaryPath, "binary");
      yield* fileSystem.chmod(binaryPath, 0o755);

      const service = yield* ResourceMonitorBinary.make().pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, "ia32"),
        Effect.provideService(HostProcess.Environment, {
          SUNBRINGER_RESOURCE_MONITOR_PATH: binaryPath,
        }),
      );

      assert.equal(yield* service.resolve, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a non-executable POSIX override", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "sunbringer-resource-monitor-binary-",
      });
      const binaryPath = `${baseDir}/custom-resource-monitor`;
      yield* fileSystem.writeFileString(binaryPath, "binary");
      yield* fileSystem.chmod(binaryPath, 0o644);

      const service = yield* ResourceMonitorBinary.make().pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
        Effect.provideService(HostProcess.Environment, {
          SUNBRINGER_RESOURCE_MONITOR_PATH: binaryPath,
        }),
      );
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, ResourceMonitorBinary.ResourceMonitorBinaryNotExecutable);
      assert.equal(error.path, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #16838 a directory resolved as the resource monitor binary
  it.effect("rejects a directory override", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "sunbringer-resource-monitor-binary-",
      });

      const service = yield* ResourceMonitorBinary.make().pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {
          SUNBRINGER_RESOURCE_MONITOR_PATH: baseDir,
        }),
      );
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, ResourceMonitorBinary.ResourceMonitorBinaryNotExecutable);
      assert.equal(error.path, baseDir);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["release", "debug"])(
    "resolves a cargo %s binary from the built server layout",
    (profile) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "sunbringer-resource-monitor-binary-",
        });
        const projectDirectory = path.join(baseDir, "repo");
        const distDirectory = path.join(projectDirectory, "apps", "server", "dist");
        const binaryDirectory = path.join(
          projectDirectory,
          "native",
          "resource-monitor",
          "target",
          profile,
        );
        const manifest = yield* fileSystem.readFileString(
          path.resolve(import.meta.dirname, "../../../../native/resource-monitor/Cargo.toml"),
        );
        const { name } = yield* decodeCargoPackage(parseToml(manifest).package);
        const binaryPath = path.join(binaryDirectory, `${name}.exe`);
        yield* fileSystem.makeDirectory(distDirectory, { recursive: true });
        yield* fileSystem.makeDirectory(binaryDirectory, { recursive: true });
        yield* fileSystem.writeFileString(binaryPath, "binary");
        yield* fileSystem.chmod(binaryPath, 0o755);

        const service = yield* ResourceMonitorBinary.make().pipe(
          // The bundled module lives in dist rather than src/resourceTelemetry.
          Effect.provideService(Path.Path, {
            ...path,
            resolve: (...segments) =>
              path.resolve(
                ...segments.map((segment) =>
                  segment === import.meta.dirname ? distDirectory : segment,
                ),
              ),
          }),
          Effect.provide(ServerConfig.layerTest(projectDirectory, baseDir)),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
          Effect.provideService(HostProcess.Environment, {}),
        );

        assert.equal(yield* service.resolve, binaryPath);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects bundled glibc binaries on musl Linux hosts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "sunbringer-resource-monitor-binary-",
      });
      const service = yield* ResourceMonitorBinary.make().pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.LinuxLibc, "musl"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, ResourceMonitorBinary.ResourceMonitorBinaryUnsupported);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
