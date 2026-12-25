#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { listGitTags } from "./resolve-previous-release-tag.ts";

export interface NightlyReleaseMetadata {
  readonly baseVersion: string;
  readonly version: string;
  readonly tag: string;
  readonly name: string;
  readonly shortSha: string;
}

const DateSchema = Schema.String.check(Schema.isPattern(/^\d{8}$/));
const RunNumberSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);
const ShaSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/i));
const DesktopPackageJsonSchema = Schema.Struct({
  version: Schema.NonEmptyString,
});

export class InvalidDesktopPackageVersionError extends Schema.TaggedError<InvalidDesktopPackageVersionError>()(
  "InvalidDesktopPackageVersionError",
  {
    version: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid desktop package version '${this.version}'.`;
  }
}

export class NightlyReleaseDesktopPackageError extends Schema.TaggedError<NightlyReleaseDesktopPackageError>()(
  "NightlyReleaseDesktopPackageError",
  {
    operation: Schema.Literals(["read", "decode"]),
    packageJsonPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} desktop package metadata at ${this.packageJsonPath}.`;
  }
}

export class NightlyReleaseGitCheckoutError extends Schema.TaggedError<NightlyReleaseGitCheckoutError>()(
  "NightlyReleaseGitCheckoutError",
  {
    gitPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to check for a git checkout at ${this.gitPath}.`;
  }
}

export class NightlyReleaseGitHubOutputConfigError extends Schema.TaggedError<NightlyReleaseGitHubOutputConfigError>()(
  "NightlyReleaseGitHubOutputConfigError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to resolve the GITHUB_OUTPUT path for nightly release metadata.";
  }
}

export class NightlyReleaseGitHubOutputAppendError extends Schema.TaggedError<NightlyReleaseGitHubOutputAppendError>()(
  "NightlyReleaseGitHubOutputAppendError",
  {
    outputPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to append nightly release metadata to ${this.outputPath}.`;
  }
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const decodeDesktopPackageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopPackageJsonSchema),
);

export const resolveNightlyBaseVersion = (version: string) => version.replace(/[-+].*$/, "");

interface VersionCore {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const parseVersionCore = (pattern: RegExp, value: string): VersionCore | undefined => {
  const match = pattern.exec(value);
  if (!match) return undefined;
  const [, major, minor, patch] = match;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
};

const compareVersionCores = (left: VersionCore, right: VersionCore) =>
  left.major - right.major || left.minor - right.minor || left.patch - right.patch;

/**
 * A stable release is tagged before its manifest bump lands on main, if it ever does, so the next
 * nightly continues from whichever is newer: the manifest or the highest exact `vX.Y.Z` tag.
 * Prerelease tags never advance the base.
 */
export const resolveNightlyTargetVersionFromTags = (
  manifestVersion: string,
  tags: ReadonlyArray<string>,
) => {
  const manifestCore = parseVersionCore(
    /^(\d+)\.(\d+)\.(\d+)$/,
    resolveNightlyBaseVersion(manifestVersion),
  );
  if (!manifestCore) {
    return Effect.fail(new InvalidDesktopPackageVersionError({ version: manifestVersion }));
  }

  let base = manifestCore;
  for (const tag of tags) {
    const tagCore = parseVersionCore(/^v(\d+)\.(\d+)\.(\d+)$/, tag);
    if (tagCore && compareVersionCores(tagCore, base) > 0) base = tagCore;
  }
  return Effect.succeed(`${base.major}.${base.minor}.${base.patch + 1}`);
};

export const resolveNightlyTargetVersion = (version: string) =>
  resolveNightlyTargetVersionFromTags(version, []);

export const PrereleaseChannel = Schema.Literals(["nightly", "preview"]);
export type PrereleaseChannel = typeof PrereleaseChannel.Type;

const CHANNEL_RELEASE_LABELS: Record<PrereleaseChannel, string> = {
  nightly: "Nightly",
  preview: "Preview (maintainer test build, do not install)",
};

export const resolveNightlyReleaseMetadata = (
  baseVersion: string,
  date: string,
  runNumber: number,
  sha: string,
  channel: PrereleaseChannel = "nightly",
) => {
  const shortSha = sha.slice(0, 12);
  const version = `${baseVersion}-${channel}.${date}.${runNumber}`;
  return {
    baseVersion,
    version,
    tag: `v${version}`,
    name: `Sunbringer ${CHANNEL_RELEASE_LABELS[channel]} ${version} (${shortSha})`,
    shortSha,
  };
};

export const readDesktopBaseVersion = Effect.fn("readDesktopBaseVersion")(function* (
  rootDir: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceRoot = rootDir ? path.resolve(rootDir) : yield* RepoRoot;
  const packageJsonPath = path.join(workspaceRoot, "apps/desktop/package.json");
  const packageJsonSource = yield* fs.readFileString(packageJsonPath).pipe(
    Effect.mapError(
      (cause) =>
        new NightlyReleaseDesktopPackageError({
          operation: "read",
          packageJsonPath,
          cause,
        }),
    ),
  );
  const packageJson = yield* decodeDesktopPackageJson(packageJsonSource).pipe(
    Effect.mapError(
      (cause) =>
        new NightlyReleaseDesktopPackageError({
          operation: "decode",
          packageJsonPath,
          cause,
        }),
    ),
  );
  // A root without its own .git (a fixture or a source export) must not read a parent repo's tags.
  const gitPath = path.join(workspaceRoot, ".git");
  const isGitCheckout = yield* fs
    .exists(gitPath)
    .pipe(Effect.mapError((cause) => new NightlyReleaseGitCheckoutError({ gitPath, cause })));
  const tags = isGitCheckout ? yield* listGitTags(workspaceRoot) : [];
  return yield* resolveNightlyTargetVersionFromTags(packageJson.version, tags);
});

export const writeNightlyReleaseOutput = Effect.fn("writeNightlyReleaseOutput")(function* (
  metadata: NightlyReleaseMetadata,
  writeGithubOutput: boolean,
) {
  const fs = yield* FileSystem.FileSystem;

  const entries = [
    ["base_version", metadata.baseVersion],
    ["version", metadata.version],
    ["tag", metadata.tag],
    ["name", metadata.name],
    ["short_sha", metadata.shortSha],
  ] as const;

  if (writeGithubOutput) {
    const githubOutputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
      Effect.mapError(
        (cause) =>
          new NightlyReleaseGitHubOutputConfigError({
            cause,
          }),
      ),
    );
    const serialized = entries.map(([key, value]) => `${key}=${value}\n`).join("");
    yield* fs.writeFileString(githubOutputPath, serialized, { flag: "a" }).pipe(
      Effect.mapError(
        (cause) =>
          new NightlyReleaseGitHubOutputAppendError({
            outputPath: githubOutputPath,
            cause,
          }),
      ),
    );
  } else {
    for (const [key, value] of entries) {
      yield* Console.log(`${key}=${value}`);
    }
  }
});

const command = Command.make(
  "resolve-nightly-release",
  {
    date: Flag.String("date").pipe(
      Flag.withSchema(DateSchema),
      Flag.withDescription("Nightly build date in YYYYMMDD."),
    ),
    runNumber: Flag.String("run-number").pipe(
      Flag.withSchema(RunNumberSchema),
      Flag.withDescription("GitHub Actions run number."),
    ),
    sha: Flag.String("sha").pipe(
      Flag.withSchema(ShaSchema),
      Flag.withDescription("Commit sha for the nightly build."),
    ),
    channel: Flag.Literals("channel", PrereleaseChannel.literals).pipe(
      Flag.withDescription("Prerelease channel whose identifier the version carries."),
      Flag.withDefault("nightly" as const),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Write values to GITHUB_OUTPUT instead of stdout."),
      Flag.withDefault(false),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription(
        "Workspace root used to resolve apps/desktop/package.json and, in a git checkout, its stable release tags.",
      ),
      Flag.optional,
    ),
  },
  ({ date, runNumber, sha, channel, githubOutput, root }) =>
    readDesktopBaseVersion(Option.getOrUndefined(root)).pipe(
      Effect.map((baseVersion) =>
        resolveNightlyReleaseMetadata(baseVersion, date, runNumber, sha, channel),
      ),
      Effect.flatMap((metadata) => writeNightlyReleaseOutput(metadata, githubOutput)),
    ),
).pipe(Command.withDescription("Resolve nightly release version metadata."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
