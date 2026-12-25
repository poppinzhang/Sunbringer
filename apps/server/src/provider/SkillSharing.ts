// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink takes no type, and Windows needs a junction to link without elevation. Effect's remove falls back to rmdir, which would delete an empty real folder; unlink only ever removes a link.
import * as NodeFSP from "node:fs/promises";

import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { antigravityUserSkillDirectories } from "./Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "./Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const SKILL_FILE = "SKILL.md";
const MANIFEST_FILE = "skill-sharing.json";

const ManifestEntry = Schema.Struct({ link: Schema.String, target: Schema.String });
type ManifestEntry = typeof ManifestEntry.Type;
const ManifestJson = Schema.fromJsonString(Schema.Struct({ links: Schema.Array(ManifestEntry) }));
const decodeManifest = Schema.decodeUnknownEffect(ManifestJson);
const encodeManifest = Schema.encodeSync(ManifestJson);

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

/** The links one reconcile made and removed. */
export interface SkillSharingResult {
  readonly linked: ReadonlyArray<string>;
  readonly unlinked: ReadonlyArray<string>;
}

const NOTHING_CHANGED: SkillSharingResult = { linked: [], unlinked: [] };

class SkillSharingLinkError extends Schema.TaggedError<SkillSharingLinkError>()(
  "SkillSharingLinkError",
  {
    operation: Schema.Literals(["link", "unlink"]),
    link: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} the shared skill at ${this.link}.`;
  }
}

export class SkillSharing extends Context.Service<
  SkillSharing,
  {
    /**
     * Links each user skill into the skill folders shared agents read, and removes the links it
     * made that no longer apply. Runs one at a time. Failures are logged, never raised.
     */
    readonly reconcile: Effect.Effect<SkillSharingResult>;
    /** Reconciles in the background now, after settings or providers change, and after each run. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/provider/SkillSharing") {}

interface SkillRoot {
  readonly directory: string;
  /** Folders the agent keeps there that are not skills of the user's own. */
  readonly reserved?: ReadonlySet<string>;
}

interface SharingPlan {
  /** Skill name to the real path of the folder that provides it, first root first. */
  readonly sources: ReadonlyMap<string, string>;
  readonly targets: ReadonlyArray<string>;
}

const instancesOf = (settings: ServerSettings) =>
  Object.entries(deriveProviderInstanceConfigMap(settings))
    .filter(([, instance]) => ["codex", "claudeAgent", "antigravity"].includes(instance.driver))
    // The default instance first, so its home wins a name over another instance's.
    .toSorted(
      ([left, a], [right, b]) =>
        Number(left !== a.driver) - Number(right !== b.driver) || left.localeCompare(right),
    )
    .map(([, instance]) => instance);

/** Changes when what a reconcile reads from settings does; off is one state whatever else changed. */
const sharingInputsKey = (settings: ServerSettings) =>
  settings.skillSharing.enabled
    ? JSON.stringify([
        settings.skillSharing.excludedSkills,
        instancesOf(settings).map((instance) => [
          instance.driver,
          resolveProviderInstanceEnabled(instance),
          instance.config,
          instance.environment,
        ]),
      ])
    : "off";

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const milestones = yield* MilestoneHub.MilestoneHub;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const manifestPath = path.join(stateDir, MANIFEST_FILE);
  const runs = yield* Semaphore.make(1);
  // One waiting request is enough: it reads everything again when it runs.
  const requests = yield* Queue.dropping<void>(1);
  const reportedOnce = new Set<string>();

  // The home this service was built with, never a default the caller's context leaves unset.
  const inHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(Path.Path, path),
    );

  const reportOnce = (key: string, message: string, annotations: Record<string, string>) => {
    if (reportedOnce.has(key)) return Effect.void;
    reportedOnce.add(key);
    return Effect.logInfo(message, annotations);
  };

  const pathType = (target: string) =>
    fs.lstat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    );

  const isSkillFolder = (directory: string) =>
    Effect.all([fs.stat(directory), fs.stat(path.join(directory, SKILL_FILE))]).pipe(
      Effect.map(([folder, file]) => folder.type === "Directory" && file.type === "File"),
      Effect.orElseSucceed(() => false),
    );

  const instanceEnvironment = (instance: ProviderInstanceConfig) =>
    inHome(mergeProviderInstanceEnvironment(instance.environment, hostEnvironment));

  // The helpers below run per instance, root, or folder inside the reconcile span, so untraced.
  const claudeHome = Effect.fnUntraced(function* (instance: ProviderInstanceConfig | undefined) {
    const config = decodeClaudeSettings(instance?.config ?? {});
    if (Option.isNone(config)) return undefined;
    const environment =
      instance === undefined ? hostEnvironment : yield* instanceEnvironment(instance);
    return yield* inHome(resolveClaudeHomePath(config.value, environment));
  });

  const codexHome = Effect.fnUntraced(function* (instance: ProviderInstanceConfig | undefined) {
    const config = decodeCodexSettings(instance?.config ?? {});
    if (Option.isNone(config)) return undefined;
    const environment =
      instance === undefined ? hostEnvironment : yield* instanceEnvironment(instance);
    const inherited = environment.CODEX_HOME?.trim();
    // Codex reads CODEX_HOME when the instance names no home of its own.
    const settings =
      config.value.homePath.trim().length === 0 &&
      config.value.shadowHomePath.trim().length === 0 &&
      inherited
        ? { ...config.value, homePath: inherited }
        : config.value;
    return (yield* inHome(resolveCodexHomeLayout(settings))).sharedHomePath;
  });

  const planSharing = Effect.fnUntraced(function* (settings: ServerSettings) {
    const instances = instancesOf(settings);
    const ofDriver = (driver: string) => instances.filter((instance) => instance.driver === driver);
    const homesOf = (
      driver: string,
      resolve: (instance: ProviderInstanceConfig | undefined) => Effect.Effect<string | undefined>,
    ) =>
      Effect.forEach([undefined, ...ofDriver(driver)], resolve).pipe(
        Effect.map((homes) => homes.filter((value) => value !== undefined)),
      );
    const codexHomes = yield* homesOf("codex", codexHome);
    const claudeHomes = yield* homesOf("claudeAgent", claudeHome);
    const enabledClaudeHomes = yield* Effect.forEach(
      ofDriver("claudeAgent").filter(resolveProviderInstanceEnabled),
      claudeHome,
    );
    const gemini = path.join(home, ".gemini");
    const [antigravitySkills, antigravityCliSkills] = antigravityUserSkillDirectories(path, gemini);
    const synced = new Set(["synced"]);
    const roots: ReadonlyArray<SkillRoot> = [
      { directory: path.join(home, ".agents", "skills") },
      ...codexHomes.map((codex) => ({ directory: path.join(codex, "skills") })),
      ...claudeHomes.map((claude) => ({
        directory: path.join(claude, "skills"),
        reserved: synced,
      })),
      { directory: antigravitySkills },
      { directory: antigravityCliSkills },
      ...[
        [".cursor", "skills"],
        [".config", "opencode", "skills"],
        [".kiro", "skills"],
        [".kimi-code", "skills"],
        [".pi", "agent", "skills"],
        [".config", "muse", "skills"],
        [".fx", "skills"],
        [".dsh", "skills"],
        [".zcode", "skills"],
      ].map((segments) => ({ directory: path.join(home, ...segments) })),
    ];
    const targets = [
      path.join(home, ".agents", "skills"),
      ...enabledClaudeHomes.flatMap((claude) =>
        claude === undefined ? [] : [path.join(claude, "skills")],
      ),
      ...(ofDriver("antigravity").some(resolveProviderInstanceEnabled) ? [antigravitySkills] : []),
    ];
    return { sources: yield* collectSources(roots), targets } satisfies SharingPlan;
  });

  const collectSources = Effect.fnUntraced(function* (roots: ReadonlyArray<SkillRoot>) {
    const sources = new Map<string, string>();
    const seenRoots = new Set<string>();
    for (const root of roots) {
      const realRoot = yield* fs.realPath(root.directory).pipe(
        Effect.map((value): string | undefined => value),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read a skill folder to share", {
            folder: root.directory,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (realRoot === undefined || seenRoots.has(realRoot)) continue;
      seenRoots.add(realRoot);
      const names = yield* fs.readDirectory(root.directory).pipe(
        Effect.map((entries): ReadonlyArray<string> => entries.toSorted()),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read a skill folder to share", {
            folder: root.directory,
            cause,
          }).pipe(Effect.as([])),
        ),
      );
      for (const name of names) {
        if (name.startsWith(".") || root.reserved?.has(name)) continue;
        const folder = path.join(root.directory, name);
        // A linked folder is someone's share, maybe ours; only real folders are skills to share.
        if ((yield* pathType(folder).pipe(Effect.orElseSucceed(() => undefined))) !== "Directory") {
          continue;
        }
        if (!(yield* isSkillFolder(folder))) continue;
        const realFolder = path.join(realRoot, name);
        const winner = sources.get(name);
        if (winner === undefined) {
          sources.set(name, realFolder);
        } else if (winner !== realFolder) {
          yield* reportOnce(
            `source:${name}:${realFolder}`,
            "Two skill folders have one name; sharing the first",
            { skill: name, shared: winner, skipped: realFolder },
          );
        }
      }
    }
    return sources;
  });

  const readManifest = fs.readFileString(manifestPath).pipe(
    Effect.flatMap(decodeManifest),
    Effect.map((manifest) => manifest.links),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
  );

  /** Whether a recorded link is still the one this service made. */
  const isRecordedLink = Effect.fnUntraced(function* (entry: ManifestEntry) {
    if ((yield* pathType(entry.link)) !== "SymbolicLink") return false;
    const value = yield* fs.readLink(entry.link);
    return path.resolve(path.dirname(entry.link), value) === path.resolve(entry.target);
  });

  const reconcileOnce = Effect.fn("SkillSharing.reconcile")(function* () {
    const settings = yield* settingsService.getSettings;
    const { enabled, excludedSkills } = settings.skillSharing;
    const isExcluded = (name: string) => isSkillDisabled(excludedSkills, name);
    const plan: SharingPlan = enabled
      ? yield* planSharing(settings)
      : { sources: new Map(), targets: [] };
    const recorded = yield* readManifest;

    const kept: Array<ManifestEntry> = [];
    const unlinked: Array<string> = [];
    for (const entry of recorded) {
      const outcome = yield* Effect.gen(function* () {
        // Gone, or replaced by the user: no longer ours to touch.
        if (!(yield* isRecordedLink(entry))) return "forget" as const;
        const applies =
          enabled && !isExcluded(path.basename(entry.link)) && (yield* isSkillFolder(entry.target));
        if (applies) return "keep" as const;
        yield* Effect.tryPromise({
          try: () => NodeFSP.unlink(entry.link),
          catch: (cause) =>
            new SkillSharingLinkError({ operation: "unlink", link: entry.link, cause }),
        });
        return "unlinked" as const;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not check a shared skill link", {
            link: entry.link,
            cause,
          }).pipe(Effect.as("keep" as const)),
        ),
      );
      if (outcome === "keep") kept.push(entry);
      if (outcome === "unlinked") unlinked.push(entry.link);
    }

    const linked: Array<ManifestEntry> = [];
    const seenTargets = new Set<string>();
    for (const target of plan.targets) {
      const realTarget = yield* fs.makeDirectory(target, { recursive: true }).pipe(
        Effect.andThen(fs.realPath(target)),
        Effect.flatMap((real) =>
          isSkillFolder(real).pipe(
            // A skill folder is never written to, even one a misconfigured home points at.
            Effect.map((isSkill) => (isSkill ? undefined : real)),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not prepare a folder to share skills into", {
            folder: target,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (realTarget === undefined || seenTargets.has(realTarget)) continue;
      seenTargets.add(realTarget);
      for (const [name, source] of plan.sources) {
        if (isExcluded(name)) continue;
        const link = path.join(target, name);
        yield* Effect.gen(function* () {
          // lstat, so a dangling link also holds the name.
          if ((yield* pathType(link)) !== undefined) {
            const real = yield* fs.realPath(link).pipe(Effect.orElseSucceed(() => undefined));
            if (real !== source) {
              yield* reportOnce(
                `target:${link}:${source}`,
                "A skill folder already has this name; leaving it as is",
                { folder: link, skipped: source },
              );
            }
            return;
          }
          yield* Effect.tryPromise({
            try: () => NodeFSP.symlink(source, link, platform === "win32" ? "junction" : "dir"),
            catch: (cause) => new SkillSharingLinkError({ operation: "link", link, cause }),
          });
          linked.push({ link, target: source });
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not link a shared skill", { link, skill: source, cause }),
          ),
        );
      }
    }

    const links = [...kept, ...linked];
    if (links.length !== recorded.length || linked.length > 0) {
      yield* writeFileStringAtomically({
        filePath: manifestPath,
        contents: `${encodeManifest({ links })}\n`,
      }).pipe(inHome, Effect.provideService(FileSystem.FileSystem, fs));
    }
    if (linked.length > 0 || unlinked.length > 0) {
      yield* Effect.logInfo("Shared skills updated", {
        linked: linked.length,
        unlinked: unlinked.length,
      });
    }
    return { linked: linked.map((entry) => entry.link), unlinked } satisfies SkillSharingResult;
  });

  const reconcile = runs.withPermits(1)(
    reconcileOnce().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Skill sharing failed", { cause }).pipe(Effect.as(NOTHING_CHANGED)),
      ),
    ),
  );

  const request = Queue.offer(requests, undefined).pipe(Effect.asVoid);

  const start = Effect.fn("SkillSharing.start")(function* () {
    const settingsChanges = yield* settingsService.subscribeChanges;
    const settledRuns = yield* milestones.subscribe({
      types: ["thread.run_settled"],
      includeSubagentChildren: true,
    });
    let lastInputs = yield* settingsService.getSettings.pipe(
      Effect.map(sharingInputsKey),
      Effect.orElseSucceed(() => undefined),
    );
    yield* forkParked(Effect.forever(Queue.take(requests).pipe(Effect.andThen(reconcile))));
    yield* request;
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const inputs = sharingInputsKey(settings);
        if (inputs === lastInputs) return Effect.void;
        lastInputs = inputs;
        return request;
      }),
    );
    // An agent may have written a skill during the run.
    yield* forkParked(
      Stream.runForEach(settledRuns, () => (lastInputs === "off" ? Effect.void : request)),
    );
  });

  return SkillSharing.of({ reconcile, start });
});

export const layer = Layer.effect(SkillSharing, make);
