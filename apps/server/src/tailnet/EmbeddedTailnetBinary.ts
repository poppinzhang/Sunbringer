import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class EmbeddedTailnetBinaryUnsupported extends Schema.TaggedError<EmbeddedTailnetBinaryUnsupported>()(
  "EmbeddedTailnetBinaryUnsupported",
  {
    platform: Schema.String,
    architecture: Schema.String,
  },
) {
  override get message(): string {
    return `Built-in Tailscale is unsupported on ${this.platform}/${this.architecture}.`;
  }
}

export class EmbeddedTailnetBinaryNotFound extends Schema.TaggedError<EmbeddedTailnetBinaryNotFound>()(
  "EmbeddedTailnetBinaryNotFound",
  {
    platform: Schema.String,
    architecture: Schema.String,
    candidates: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `The built-in Tailscale node was not found for ${this.platform}/${this.architecture}.`;
  }
}

export class EmbeddedTailnetBinaryNotExecutable extends Schema.TaggedError<EmbeddedTailnetBinaryNotExecutable>()(
  "EmbeddedTailnetBinaryNotExecutable",
  {
    path: Schema.String,
    mode: Schema.Number,
  },
) {
  override get message(): string {
    return `The built-in Tailscale node at '${this.path}' is not executable.`;
  }
}

export type EmbeddedTailnetBinaryError =
  | EmbeddedTailnetBinaryUnsupported
  | EmbeddedTailnetBinaryNotFound
  | EmbeddedTailnetBinaryNotExecutable;

export class EmbeddedTailnetBinary extends Context.Service<
  EmbeddedTailnetBinary,
  {
    readonly resolve: Effect.Effect<string, EmbeddedTailnetBinaryError>;
  }
>()("t3/tailnet/EmbeddedTailnetBinary") {}

const binaryName = (platform: NodeJS.Platform) =>
  platform === "win32" ? "sunbringer-tailnet.exe" : "sunbringer-tailnet";

// The Go node is statically linked, so one Linux build serves glibc and musl hosts alike.
function tailnetPlatformKey(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): string | undefined {
  if (
    (platform !== "darwin" && platform !== "linux" && platform !== "win32") ||
    (architecture !== "arm64" && architecture !== "x64")
  ) {
    return undefined;
  }
  return `${platform}-${architecture}`;
}

export const make = Effect.fn("tailnet.embeddedTailnetBinary.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const executableName = binaryName(platform);
  const platformKey = tailnetPlatformKey(platform, architecture);
  const distPlatformKeys =
    platformKey === undefined
      ? []
      : platform === "win32"
        ? [`windows-${architecture}`, platformKey]
        : [platformKey];
  const overrideCandidates = [
    environment.SUNBRINGER_TAILNET_NODE_PATH,
    config.tailnetNodePath,
  ].filter((candidate): candidate is string => Boolean(candidate));
  const bundledCandidates =
    platformKey === undefined
      ? []
      : [
          path.resolve(import.meta.dirname, "tailnet-node", platformKey, executableName),
          path.resolve(import.meta.dirname, "tailnet-node", executableName),
          path.resolve(import.meta.dirname, "../tailnet-node", executableName),
          // `scripts/build-tailnet-node.mjs` output (`windows-*` on win32), from src/tailnet and from dist.
          ...distPlatformKeys.flatMap((key) => [
            path.resolve(
              import.meta.dirname,
              "../../../../native/tailnet-node/dist",
              key,
              executableName,
            ),
            path.resolve(
              import.meta.dirname,
              "../../../native/tailnet-node/dist",
              key,
              executableName,
            ),
          ]),
          path.resolve(import.meta.dirname, "../../../../native/tailnet-node/dist", executableName),
          path.resolve(import.meta.dirname, "../../../native/tailnet-node/dist", executableName),
        ];
  if (overrideCandidates.length === 0 && bundledCandidates.length === 0) {
    return EmbeddedTailnetBinary.of({
      resolve: Effect.fail(new EmbeddedTailnetBinaryUnsupported({ platform, architecture })),
    });
  }

  const candidates = [...overrideCandidates, ...bundledCandidates];

  const resolve: EmbeddedTailnetBinary["Service"]["resolve"] = Effect.gen(function* () {
    for (const candidate of candidates) {
      const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (!exists) continue;

      const stat = yield* fileSystem.stat(candidate).pipe(Effect.option);
      if (Option.isSome(stat)) {
        // Windows skips exec-bit checks, so directories would otherwise pass until spawn.
        const unusable =
          stat.value.type === "Directory" ||
          (platform !== "win32" && (stat.value.mode & 0o111) === 0);
        if (unusable) {
          return yield* new EmbeddedTailnetBinaryNotExecutable({
            path: candidate,
            mode: stat.value.mode,
          });
        }
      }

      return candidate;
    }

    return yield* new EmbeddedTailnetBinaryNotFound({ platform, architecture, candidates });
  });

  return EmbeddedTailnetBinary.of({ resolve });
});

export const layer = Layer.effect(EmbeddedTailnetBinary, make());
