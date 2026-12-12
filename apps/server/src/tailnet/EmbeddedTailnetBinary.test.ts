import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as EmbeddedTailnetBinary from "./EmbeddedTailnetBinary.ts";

// NTFS lacks the POSIX exec bits these overrides are checked against.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const makeResolver = (options: {
  readonly baseDir: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly environment?: Record<string, string>;
  readonly tailnetNodePath?: string;
  readonly projectDirectory?: string;
}) =>
  EmbeddedTailnetBinary.make().pipe(
    Effect.provideServiceEffect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        tailnetNodePath: options.tailnetNodePath,
      })),
    ),
    Effect.provide(
      ServerConfig.layerTest(options.projectDirectory ?? process.cwd(), options.baseDir),
    ),
    Effect.provideService(HostProcess.Platform, options.platform),
    Effect.provideService(HostProcess.Architecture, options.architecture),
    Effect.provideService(HostProcess.Environment, options.environment ?? {}),
  );

const writeExecutable = Effect.fn(function* (binaryPath: string, mode = 0o755) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(binaryPath), { recursive: true });
  yield* fileSystem.writeFileString(binaryPath, "binary");
  yield* fileSystem.chmod(binaryPath, mode);
});

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
  fileSystem.makeTempDirectoryScoped({ prefix: "t3-tailnet-binary-" }),
);

describe("EmbeddedTailnetBinary", () => {
  it.effect.skipIf(windowsHost)("resolves an environment override on an unsupported platform", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempDir;
      const binaryPath = `${baseDir}/custom-tailnet`;
      yield* writeExecutable(binaryPath);

      const service = yield* makeResolver({
        baseDir,
        platform: "freebsd",
        architecture: "ia32",
        environment: { SUNBRINGER_TAILNET_NODE_PATH: binaryPath },
      });

      assert.equal(yield* service.resolve, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)("prefers the environment override over the desktop path", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempDir;
      const fromEnvironment = `${baseDir}/env/sunbringer-tailnet`;
      const fromDesktop = `${baseDir}/desktop/sunbringer-tailnet`;
      yield* writeExecutable(fromEnvironment);
      yield* writeExecutable(fromDesktop);

      const preferred = yield* makeResolver({
        baseDir,
        platform: "darwin",
        architecture: "arm64",
        environment: { SUNBRINGER_TAILNET_NODE_PATH: fromEnvironment },
        tailnetNodePath: fromDesktop,
      });
      assert.equal(yield* preferred.resolve, fromEnvironment);

      const desktopOnly = yield* makeResolver({
        baseDir,
        platform: "darwin",
        architecture: "arm64",
        tailnetNodePath: fromDesktop,
      });
      assert.equal(yield* desktopOnly.resolve, fromDesktop);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a non-executable POSIX override", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempDir;
      const binaryPath = `${baseDir}/sunbringer-tailnet`;
      yield* writeExecutable(binaryPath, 0o644);

      const service = yield* makeResolver({
        baseDir,
        platform: "linux",
        architecture: "x64",
        environment: { SUNBRINGER_TAILNET_NODE_PATH: binaryPath },
      });
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, EmbeddedTailnetBinary.EmbeddedTailnetBinaryNotExecutable);
      assert.equal(error.path, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a directory override, even on Windows", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempDir;

      const service = yield* makeResolver({
        baseDir,
        platform: "win32",
        architecture: "arm64",
        environment: { SUNBRINGER_TAILNET_NODE_PATH: baseDir },
      });
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, EmbeddedTailnetBinary.EmbeddedTailnetBinaryNotExecutable);
      assert.equal(error.path, baseDir);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an unsupported platform when nothing overrides it", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempDir;

      const service = yield* makeResolver({ baseDir, platform: "linux", architecture: "ia32" });
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, EmbeddedTailnetBinary.EmbeddedTailnetBinaryUnsupported);
      assert.equal(error.architecture, "ia32");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports every searched path when the node is missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = yield* tempDir;
      const missing = `${baseDir}/missing/sunbringer-tailnet`;

      const service = yield* makeResolver({
        baseDir,
        platform: "win32",
        architecture: "x64",
        environment: { SUNBRINGER_TAILNET_NODE_PATH: missing },
      });
      const error = yield* Effect.flip(service.resolve);

      assert.instanceOf(error, EmbeddedTailnetBinary.EmbeddedTailnetBinaryNotFound);
      assert.equal(error.candidates[0], missing);
      const bundled = path.join("win32-x64", "sunbringer-tailnet.exe");
      assert.isTrue(error.candidates.some((candidate) => candidate.endsWith(bundled)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["darwin", "arm64", "darwin-arm64", "sunbringer-tailnet"],
    ["linux", "x64", "linux-x64", "sunbringer-tailnet"],
    ["win32", "x64", "windows-x64", "sunbringer-tailnet.exe"],
  ] as const)(
    "resolves the %s-%s build from the built server layout",
    ([platform, arch, distKey, exe]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* tempDir;
        const projectDirectory = path.join(baseDir, "repo");
        const distDirectory = path.join(projectDirectory, "apps", "server", "dist");
        const binaryPath = path.join(
          projectDirectory,
          "native",
          "tailnet-node",
          "dist",
          distKey,
          exe,
        );
        yield* fileSystem.makeDirectory(distDirectory, { recursive: true });
        yield* writeExecutable(binaryPath);

        const service = yield* makeResolver({
          baseDir,
          projectDirectory,
          platform,
          architecture: arch,
        }).pipe(
          // The bundled module lives in dist rather than src/tailnet.
          Effect.provideService(Path.Path, {
            ...path,
            resolve: (...segments) =>
              path.resolve(
                ...segments.map((segment) =>
                  segment === import.meta.dirname ? distDirectory : segment,
                ),
              ),
          }),
        );

        assert.equal(yield* service.resolve, binaryPath);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the bundled Linux build on musl hosts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = yield* tempDir;
      const bundleDirectory = path.join(baseDir, "bundle");
      const binaryPath = path.join(
        bundleDirectory,
        "tailnet-node",
        "linux-arm64",
        "sunbringer-tailnet",
      );
      yield* writeExecutable(binaryPath);

      const service = yield* makeResolver({
        baseDir,
        platform: "linux",
        architecture: "arm64",
      }).pipe(
        Effect.provideService(HostProcess.LinuxLibc, "musl"),
        Effect.provideService(Path.Path, {
          ...path,
          resolve: (...segments) =>
            path.resolve(
              ...segments.map((segment) =>
                segment === import.meta.dirname ? bundleDirectory : segment,
              ),
            ),
        }),
      );

      assert.equal(yield* service.resolve, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
