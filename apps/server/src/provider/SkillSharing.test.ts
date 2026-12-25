import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as SkillSharing from "./SkillSharing.ts";

const claude = ProviderDriverKind.make("claudeAgent");

interface Harness {
  readonly home: string;
  readonly sharing: SkillSharing.SkillSharing["Service"];
  readonly settings: ServerSettingsService.ServerSettingsService["Service"];
  readonly manifestPath: string;
  readonly logs: Array<Logger.Options<unknown>>;
}

/** Every root, target and the manifest live in fresh temp folders; nothing reads the real home. */
const withSharing = <A, E>(
  settings: (home: string) => DeepPartial<ServerSettings>,
  use: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "skill-sharing-home-" });
    const logs: Array<Logger.Options<unknown>> = [];
    return yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return yield* use({
        home,
        sharing: yield* SkillSharing.SkillSharing,
        settings: yield* ServerSettingsService.ServerSettingsService,
        manifestPath: path.join(stateDir, "skill-sharing.json"),
        logs,
      });
    }).pipe(
      Effect.provide(
        SkillSharing.layer.pipe(
          Layer.provideMerge(ServerSettingsService.layerTest(settings(home))),
          Layer.provideMerge(MilestoneHub.layer),
          Layer.provideMerge(
            ServerConfig.ServerConfig.layerTest(home, { prefix: "skill-sharing-state-" }),
          ),
          Layer.merge(
            Logger.layer([Logger.make((entry) => logs.push(entry))], { mergeWithExisting: false }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// The test settings register a Claude; with it off, ~/.agents/skills is the only target.
const sharingOn = () => ({
  skillSharing: { enabled: true },
  providerInstances: { claudeAgent: { driver: claude, enabled: false } },
});

const writeSkill = Effect.fn("writeSkill")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(folder, { recursive: true });
  yield* fs.writeFileString(path.join(folder, "SKILL.md"), `# ${path.basename(folder)}\n`);
  return yield* fs.realPath(folder);
});

/** Each symlink directly in `folder`, by name, with what it points at. */
const linksIn = Effect.fn("linksIn")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const links: Record<string, string> = {};
  for (const name of (yield* fs.readDirectory(folder)).toSorted()) {
    const entry = path.join(folder, name);
    if ((yield* fs.lstat(entry)).type === "SymbolicLink") links[name] = yield* fs.readLink(entry);
  }
  return links;
});

const entryType = Effect.fn("entryType")(function* (entry: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(entry).pipe(
    Effect.map((info): string => info.type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("missing")),
  );
});

const recordedLinks = Effect.fn("recordedLinks")(function* (manifestPath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(manifestPath).pipe(
    Effect.map((text) =>
      (JSON.parse(text) as { links: Array<{ link: string }> }).links.map(({ link }) => link),
    ),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
  );
});

describe("SkillSharing", () => {
  it.effect("links each user skill into the folders agents without it read", () =>
    withSharing(
      (home) => ({
        skillSharing: { enabled: true },
        providerInstances: {
          claudeAgent: { driver: claude, enabled: true },
          claudeWork: {
            driver: claude,
            enabled: true,
            config: { homePath: `${home}/claude-work` },
          },
          claudeOff: { driver: claude, enabled: false, config: { homePath: `${home}/claude-off` } },
          antigravity: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      }),
      ({ home, sharing, manifestPath }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const at = (...segments: Array<string>) => path.join(home, ...segments);
          const review = yield* writeSkill(at(".codex", "skills", "review"));
          const deploy = yield* writeSkill(at(".claude", "skills", "deploy"));
          const notes = yield* writeSkill(at(".kiro", "skills", "notes"));
          const plan = yield* writeSkill(at(".agents", "skills", "plan"));
          // Not the user's own: Codex's bundled skills and Claude's synced ones.
          yield* writeSkill(at(".codex", "skills", ".system", "bundled"));
          yield* writeSkill(at(".codex", "skills", ".hidden"));
          yield* writeSkill(at(".claude", "skills", "synced"));
          // A turned-off Claude gets no links, but its skills still reach the other agents.
          const offline = yield* writeSkill(at("claude-off", "skills", "offline"));
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(at(".cursor", "skills", "no-skill-file"), { recursive: true });

          const result = yield* sharing.reconcile;

          const everySkill = { deploy, notes, offline, plan, review };
          expect(yield* linksIn(at(".agents", "skills"))).toEqual({
            deploy,
            notes,
            offline,
            review,
          });
          expect(yield* linksIn(at(".claude", "skills"))).toEqual({ notes, offline, plan, review });
          expect(yield* linksIn(at("claude-work", "skills"))).toEqual(everySkill);
          expect(yield* linksIn(at(".gemini", "config", "skills"))).toEqual(everySkill);
          expect(yield* linksIn(at("claude-off", "skills"))).toEqual({});
          expect(result.linked).toHaveLength(18);
          expect(yield* recordedLinks(manifestPath)).toEqual(result.linked);

          // A second run finds everything in place.
          expect(yield* sharing.reconcile).toEqual({ linked: [], unlinked: [] });
        }),
    ),
  );

  it.effect("gives a name to the first folder that has it", () =>
    withSharing(
      () => ({
        skillSharing: { enabled: true },
        providerInstances: {
          antigravity: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
        },
      }),
      ({ home, sharing }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const at = (...segments: Array<string>) => path.join(home, ...segments);
          const ownPlan = yield* writeSkill(at(".agents", "skills", "plan"));
          yield* writeSkill(at(".codex", "skills", "plan"));
          const codexTool = yield* writeSkill(at(".codex", "skills", "tool"));
          yield* writeSkill(at(".kiro", "skills", "tool"));

          yield* sharing.reconcile;

          expect(yield* linksIn(at(".gemini", "config", "skills"))).toEqual({
            plan: ownPlan,
            tool: codexTool,
          });
          expect(yield* linksIn(at(".agents", "skills"))).toEqual({ tool: codexTool });
        }),
    ),
  );

  it.effect("leaves a folder, a link of the user's and a dangling link alone", () =>
    withSharing(sharingOn, ({ home, sharing, settings, manifestPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const shared = path.join(home, ".agents", "skills");
        for (const name of ["kept", "linked", "dangling"]) {
          yield* writeSkill(path.join(home, ".codex", "skills", name));
        }
        // Not a skill itself, so it is no source either; only its name is taken.
        yield* fs.makeDirectory(path.join(shared, "kept"), { recursive: true });
        yield* fs.writeFileString(path.join(shared, "kept", "notes.md"), "mine\n");
        const elsewhere = yield* writeSkill(path.join(home, "elsewhere"));
        yield* fs.symlink(elsewhere, path.join(shared, "linked"));
        yield* fs.symlink(path.join(home, "gone"), path.join(shared, "dangling"));

        const enabled = yield* sharing.reconcile;
        yield* settings.updateSettings({ skillSharing: { enabled: false } });
        const disabled = yield* sharing.reconcile;

        expect(enabled.linked).toEqual([]);
        expect(disabled.unlinked).toEqual([]);
        expect(yield* fs.readFileString(path.join(shared, "kept", "notes.md"))).toBe("mine\n");
        expect(yield* linksIn(shared)).toEqual({
          dangling: path.join(home, "gone"),
          linked: elsewhere,
        });
        expect(yield* recordedLinks(manifestPath)).toEqual([]);
      }),
    ),
  );

  it.effect("removes only the links it made and still holds, on exclude and on disable", () =>
    withSharing(sharingOn, ({ home, sharing, settings, manifestPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const shared = path.join(home, ".agents", "skills");
        const sources = path.join(home, ".codex", "skills");
        for (const name of ["excluded", "kept", "relinked", "replaced"]) {
          yield* writeSkill(path.join(sources, name));
        }
        expect((yield* sharing.reconcile).linked).toHaveLength(4);
        // The user takes two names over: one with a link of their own, one with a real folder.
        const theirs = yield* writeSkill(path.join(home, "theirs"));
        yield* fs.remove(path.join(shared, "relinked"));
        yield* fs.symlink(theirs, path.join(shared, "relinked"));
        yield* fs.remove(path.join(shared, "replaced"));
        yield* fs.makeDirectory(path.join(shared, "replaced"));

        yield* settings.updateSettings({ skillSharing: { excludedSkills: ["Excluded"] } });
        const excluded = yield* sharing.reconcile;
        expect(excluded).toEqual({ linked: [], unlinked: [path.join(shared, "excluded")] });
        expect(yield* recordedLinks(manifestPath)).toEqual([path.join(shared, "kept")]);

        yield* settings.updateSettings({ skillSharing: { enabled: false } });
        const disabled = yield* sharing.reconcile;
        expect(disabled.unlinked).toEqual([path.join(shared, "kept")]);
        expect(yield* linksIn(shared)).toEqual({ relinked: theirs });
        expect(yield* entryType(path.join(shared, "replaced"))).toBe("Directory");
        expect(yield* recordedLinks(manifestPath)).toEqual([]);
        // The skills themselves are untouched.
        for (const name of ["excluded", "kept", "relinked", "replaced"]) {
          expect(yield* entryType(path.join(sources, name, "SKILL.md"))).toBe("File");
        }
      }),
    ),
  );

  it.effect("removes its link to a skill that was deleted", () =>
    withSharing(sharingOn, ({ home, sharing, manifestPath }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = path.join(home, ".codex", "skills", "retired");
        yield* writeSkill(source);
        yield* sharing.reconcile;
        yield* fs.remove(source, { recursive: true });

        const link = path.join(home, ".agents", "skills", "retired");
        expect(yield* sharing.reconcile).toEqual({ linked: [], unlinked: [link] });
        expect(yield* entryType(link)).toBe("missing");
        expect(yield* recordedLinks(manifestPath)).toEqual([]);
      }),
    ),
  );

  it.effect("logs a skill folder it cannot read and shares the rest", () =>
    withSharing(sharingOn, ({ home, sharing, logs }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const review = yield* writeSkill(path.join(home, ".codex", "skills", "review"));
        const unreadable = path.join(home, ".kiro", "skills");
        yield* fs.makeDirectory(path.dirname(unreadable), { recursive: true });
        // readDirectory fails here whoever runs the test, root included.
        yield* fs.writeFileString(unreadable, "not a folder\n");

        yield* sharing.reconcile;

        expect(yield* linksIn(path.join(home, ".agents", "skills"))).toEqual({ review });
        const warnings = logs.filter((entry) => entry.logLevel === "Warn");
        expect(warnings.map((entry) => Logger.formatLogFmt.log(entry))).toEqual([
          expect.stringContaining(unreadable),
        ]);
      }),
    ),
  );
});
