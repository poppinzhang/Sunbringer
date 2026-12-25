import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";

import {
  readDesktopBaseVersion,
  resolveNightlyReleaseMetadata,
  resolveNightlyTargetVersion,
  resolveNightlyTargetVersionFromTags,
  writeNightlyReleaseOutput,
} from "./resolve-nightly-release.ts";

const ScriptTestLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

const writeDesktopManifest = Effect.fn("writeDesktopManifest")(function* (
  root: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageJsonPath = path.join(root, "apps/desktop/package.json");
  yield* fs.makeDirectory(path.dirname(packageJsonPath), { recursive: true });
  yield* fs.writeFileString(packageJsonPath, `{ "version": "${version}" }\n`);
});

// An empty global config keeps the user's signing, hooks and templates out of fixture commits.
const makeGit = Effect.fn("makeGit")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const emptyConfig = path.join(baseDir, "empty.gitconfig");
  yield* fs.writeFileString(emptyConfig, "");

  return Effect.fn("git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(
        "git",
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        {
          cwd,
          env: { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" },
          extendEnv: true,
        },
      ),
    );
    assert.equal(exitCode, 0, `git ${args.join(" ")} failed`);
  });
});

// The manifest on main still says 0.1.9 after v0.1.10 shipped without its finalize bump.
const makeTaggedRepo = Effect.fn("makeTaggedRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "resolve-nightly-release-" });
  const repo = path.join(baseDir, "repo");
  const git = yield* makeGit(baseDir);

  yield* writeDesktopManifest(repo, "0.1.9");
  yield* git(repo, "init", "--quiet");
  yield* git(repo, "add", ".");
  yield* git(repo, "commit", "--quiet", "--no-verify", "-m", "fixture");
  for (const tag of [
    "v0.1.9",
    "v0.1.10",
    "v0.1.11-nightly.20261213.1",
    "v0.2.0-preview.20261213.1",
    "v1.0.0-rc.1",
    "update-feed",
  ]) {
    yield* git(repo, "tag", tag);
  }

  return { baseDir, repo, git };
});

it.effect("increments the patch of stable and prerelease manifest versions", () =>
  Effect.gen(function* () {
    assert.equal(yield* resolveNightlyTargetVersion("0.1.9"), "0.1.10");
    assert.equal(yield* resolveNightlyTargetVersion("9.9.9-smoke.0"), "9.9.10");
    assert.equal(yield* resolveNightlyTargetVersion("1.2.3+build.7"), "1.2.4");
    assert.equal(yield* resolveNightlyTargetVersionFromTags("0.1.9", []), "0.1.10");
  }),
);

it.effect("continues from a stable tag newer than the manifest and ignores prerelease tags", () =>
  Effect.gen(function* () {
    const target = yield* resolveNightlyTargetVersionFromTags("0.1.9", [
      "v0.1.11-nightly.20261213.1",
      "v0.1.10",
      "v0.1.9",
      "v0.2.0-preview.1",
      "v0.2.0-preview.20261213.1",
      "nightly-v0.3.0-nightly.20261213.1",
      "update-feed",
      "v1.0.0-rc.1",
      "v1.0.0+build.1",
      "1.0.0",
    ]);

    assert.equal(target, "0.1.11");
  }),
);

it.effect("compares stable tags numerically, not lexically", () =>
  Effect.gen(function* () {
    assert.equal(
      yield* resolveNightlyTargetVersionFromTags("0.9.0", ["v0.10.0", "v0.9.99", "v0.2.0"]),
      "0.10.1",
    );
  }),
);

it.effect("keeps a manifest version newer than every stable tag", () =>
  Effect.gen(function* () {
    assert.equal(yield* resolveNightlyTargetVersionFromTags("0.2.0", ["v0.1.9"]), "0.2.1");
    assert.equal(yield* resolveNightlyTargetVersionFromTags("0.2.0-beta.1", ["v0.1.10"]), "0.2.1");
  }),
);

it.effect("rejects an invalid manifest version even when stable tags exist", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(resolveNightlyTargetVersionFromTags("1.2", ["v1.2.0"]));

    assert.equal(error._tag, "InvalidDesktopPackageVersionError");
    assert.equal(error.version, "1.2");
  }),
);

it.effect("builds nightly and preview release metadata", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      resolveNightlyReleaseMetadata("0.1.10", "20261213", 42, "abcdef1234567890abcd"),
      {
        baseVersion: "0.1.10",
        version: "0.1.10-nightly.20261213.42",
        tag: "v0.1.10-nightly.20261213.42",
        name: "Sunbringer Nightly 0.1.10-nightly.20261213.42 (abcdef123456)",
        shortSha: "abcdef123456",
      },
    );
    assert.deepStrictEqual(
      resolveNightlyReleaseMetadata("0.1.10", "20261213", 42, "abcdef1234567890abcd", "preview"),
      {
        baseVersion: "0.1.10",
        version: "0.1.10-preview.20261213.42",
        tag: "v0.1.10-preview.20261213.42",
        name: "Sunbringer Preview (maintainer test build, do not install) 0.1.10-preview.20261213.42 (abcdef123456)",
        shortSha: "abcdef123456",
      },
    );
  }),
);

it.layer(ScriptTestLayer)("resolve-nightly-release on disk", (it) => {
  it.effect("reads stable tags from a git checkout and from its worktrees", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { baseDir, repo, git } = yield* makeTaggedRepo();
      const worktree = path.join(baseDir, "worktree");
      yield* git(repo, "worktree", "add", "--quiet", worktree);

      assert.equal(yield* readDesktopBaseVersion(repo), "0.1.11");
      assert.equal(yield* readDesktopBaseVersion(worktree), "0.1.11");
    }),
  );

  it.effect("uses only the manifest when the root has no .git, even inside a tagged repo", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repo } = yield* makeTaggedRepo();
      const nested = path.join(repo, "fixture");
      yield* writeDesktopManifest(nested, "0.1.9");
      const standalone = yield* fs.makeTempDirectoryScoped({ prefix: "resolve-nightly-release-" });
      yield* writeDesktopManifest(standalone, "9.9.9-smoke.0");

      assert.equal(yield* readDesktopBaseVersion(nested), "0.1.10");
      assert.equal(yield* readDesktopBaseVersion(standalone), "9.9.10");
    }),
  );

  it.effect("fails on an invalid desktop manifest version", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "resolve-nightly-release-" });
      yield* writeDesktopManifest(root, "not-a-version");

      const error = yield* Effect.flip(readDesktopBaseVersion(root));

      assert.equal(error._tag, "InvalidDesktopPackageVersionError");
      assert.include(error.message, "not-a-version");
    }),
  );

  it.effect("prints the output keys the release workflow reads", () =>
    Effect.gen(function* () {
      yield* writeNightlyReleaseOutput(
        resolveNightlyReleaseMetadata("0.1.11", "20261213", 7, "0123456789abcdef"),
        false,
      );

      assert.deepStrictEqual(yield* TestConsole.logLines, [
        "base_version=0.1.11",
        "version=0.1.11-nightly.20261213.7",
        "tag=v0.1.11-nightly.20261213.7",
        "name=Sunbringer Nightly 0.1.11-nightly.20261213.7 (0123456789ab)",
        "short_sha=0123456789ab",
      ]);
    }),
  );
});
