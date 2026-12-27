import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectMemoryError, type ProjectBuildMemoryResult } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type TextGeneratorConfig,
  type TextGeneratorModel,
} from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { textGeneratorModelsKey } from "@t3tools/client-runtime/text-generators";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProjectMemoryModelOptions,
  collectProjectMemoryTextGeneratorTargets,
  formatProjectMemoryBuildCounts,
  formatProjectMemoryBuildFailures,
  formatProjectMemoryModelOptionDescription,
  resolveProjectMemoryBuildState,
  resolveProjectMemoryModelDisplay,
  summarizeProjectMemoryBuildOutcomes,
} from "./projectMemorySettings.logic";
import type { SettingsTarget } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";

const localId = EnvironmentId.make("local");
const remoteId = EnvironmentId.make("remote");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const customGenId = ProviderInstanceId.make("openrouter");
const generatorConfig = {
  kind: "openaiCompatible" as const,
  label: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: "redacted",
  enabled: true,
};

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  },
): ServerProvider {
  return {
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly label?: string;
  readonly settings?: Partial<ServerSettings>;
  readonly projectMemoryCapability?: boolean;
  readonly allowedDrivers?: ReadonlyArray<ProviderDriverKind>;
}): SettingsTarget {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...input.settings,
  };
  return {
    environmentId: input.environmentId,
    label: input.label ?? input.environmentId,
    serverConfig: {
      settings,
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          ...(input.projectMemoryCapability === undefined
            ? {}
            : { projectMemory: input.projectMemoryCapability }),
        },
      },
      ...(input.allowedDrivers === undefined
        ? {}
        : {
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { providers: { allowedDrivers: input.allowedDrivers } },
            },
          }),
    },
  } as unknown as SettingsTarget;
}

function providersMap(
  entries: ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<ServerProvider>]>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>> {
  return new Map(entries);
}

const codexProvider = makeProvider({
  instanceId: codexId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  models: [
    { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
    { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
  ],
});

const claudeProvider = makeProvider({
  instanceId: claudeId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  models: [
    { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isCustom: false, capabilities: null },
    {
      slug: "claude-session-only",
      name: "Session Only",
      isCustom: false,
      supportsTextGeneration: false,
      capabilities: null,
    },
  ],
});

describe("projectMemorySettings.logic", () => {
  it("compares saved selections by value and distinguishes a default from a pinned model", () => {
    const first = makeEnvironment({
      environmentId: localId,
      settings: {
        projectMemoryEnabled: true,
        projectMemoryModelSelection: createModelSelection(claudeId, "claude-haiku-4-5"),
      },
    });
    const second = makeEnvironment({
      environmentId: remoteId,
      settings: {
        projectMemoryEnabled: false,
        projectMemoryModelSelection: createModelSelection(claudeId, "claude-haiku-4-5"),
      },
    });

    const targets = resolveMobileSettingsTargets([first, second], null);
    expect(resolveProjectMemoryModelDisplay(targets, new Map()).uniform).toEqual({
      mixed: false,
      value: createModelSelection(claudeId, "claude-haiku-4-5"),
    });

    const differing = makeEnvironment({
      environmentId: remoteId,
      settings: { projectMemoryModelSelection: null },
    });
    expect(
      resolveProjectMemoryModelDisplay(
        resolveMobileSettingsTargets([first, differing], null),
        new Map(),
      ).uniform,
    ).toEqual({ mixed: true, value: null });
  });

  it("resolves active model label for default, pinned, fallback, unloaded providers, and mixed selections", () => {
    const defaultEnv = makeEnvironment({
      environmentId: localId,
      settings: {
        projectMemoryEnabled: true,
        projectMemoryModelSelection: null,
        textGenerationModelSelection: createModelSelection(codexId, "gpt-5.4-mini"),
      },
    });
    const localProviders = providersMap([[localId, [codexProvider, claudeProvider]]]);
    const defaultDisplay = resolveProjectMemoryModelDisplay(
      resolveMobileSettingsTargets([defaultEnv], null),
      localProviders,
    );
    expect(defaultDisplay.defaultSelected).toBe(true);
    expect(defaultDisplay.fellBack).toBe(false);
    expect(defaultDisplay.activeLabel).toBe(
      "Text generation model (default): GPT-5.4 Mini · Codex",
    );

    const pinnedEnv = makeEnvironment({
      environmentId: localId,
      settings: {
        projectMemoryEnabled: true,
        projectMemoryModelSelection: createModelSelection(claudeId, "claude-haiku-4-5"),
        textGenerationModelSelection: createModelSelection(codexId, "gpt-5.4-mini"),
      },
    });
    const pinnedDisplay = resolveProjectMemoryModelDisplay(
      resolveMobileSettingsTargets([pinnedEnv], null),
      localProviders,
    );
    expect(pinnedDisplay.defaultSelected).toBe(false);
    expect(pinnedDisplay.fellBack).toBe(false);
    expect(pinnedDisplay.activeLabel).toBe("Claude Haiku 4.5 · Claude");
    expect(pinnedDisplay.pickerValue).toBe("claudeAgent:claude-haiku-4-5");

    // While providers have not loaded yet (absent from map), settings are trusted without false fallback.
    const unloadedDisplay = resolveProjectMemoryModelDisplay(
      resolveMobileSettingsTargets([pinnedEnv], null),
      providersMap([]),
    );
    expect(unloadedDisplay.fellBack).toBe(false);

    // Pinned provider lacks text-generation capability -> resolveProjectMemoryModelSelection falls back.
    const incapableClaude = makeProvider({
      ...claudeProvider,
      supportsTextGeneration: false,
    });
    const fallbackDisplay = resolveProjectMemoryModelDisplay(
      resolveMobileSettingsTargets([pinnedEnv], null),
      providersMap([[localId, [codexProvider, incapableClaude]]]),
    );
    expect(fallbackDisplay.fellBack).toBe(true);
    expect(fallbackDisplay.activeLabel).toBe(
      "Using GPT-5.4 Mini · Codex (Claude Haiku 4.5 · Claude unavailable)",
    );

    const mixedDisplay = resolveProjectMemoryModelDisplay(
      resolveMobileSettingsTargets([defaultEnv, pinnedEnv], null),
      localProviders,
    );
    expect(mixedDisplay.uniform.mixed).toBe(true);
    expect(mixedDisplay.activeLabel).toBe("Mixed");
  });

  it("filters model options to text-generation-capable providers, enabled text generators, and respects policy", () => {
    const disabledGeneratorConfig = {
      ...generatorConfig,
      label: "Disabled Gen",
      enabled: false,
    };
    const localEnv = makeEnvironment({
      environmentId: localId,
      label: "Local",
      settings: {
        projectMemoryEnabled: true,
        providerModelPreferences: {
          [codexId]: { hiddenModels: ["gpt-5.4"], modelOrder: [] },
        },
        textGenerators: {
          [customGenId]: generatorConfig,
          [ProviderInstanceId.make("disabled-gen")]: disabledGeneratorConfig,
        },
      },
    });
    const remoteEnv = makeEnvironment({
      environmentId: remoteId,
      label: "Remote",
      settings: { projectMemoryEnabled: true },
      allowedDrivers: [ProviderDriverKind.make("codex")],
    });
    const byEnv = providersMap([
      [
        localId,
        [
          codexProvider,
          claudeProvider,
          makeProvider({
            instanceId: ProviderInstanceId.make("incapable"),
            driver: ProviderDriverKind.make("cursor"),
            supportsTextGeneration: false,
            models: [
              { slug: "cursor-model", name: "Cursor Model", isCustom: false, capabilities: null },
            ],
          }),
        ],
      ],
      [remoteId, [codexProvider, claudeProvider]],
    ]);

    const targets = resolveMobileSettingsTargets([localEnv, remoteEnv], null);
    const generatorTargets = collectProjectMemoryTextGeneratorTargets(
      targets,
      new Set([localId, remoteId]),
    );
    expect(generatorTargets).toHaveLength(1);
    expect(generatorTargets[0]?.id).toBe(customGenId);

    const key = textGeneratorModelsKey(localId, customGenId, generatorConfig);
    const catalog = new Map<string, ReadonlyArray<TextGeneratorModel>>([
      [key, [{ id: "openai/gpt-4.1-mini", name: "GPT-4.1 Mini" }]],
    ]);

    const options = buildProjectMemoryModelOptions(targets, byEnv, catalog);
    expect(options.map((option) => option.id)).toEqual([
      "codex:gpt-5.4-mini",
      "claudeAgent:claude-haiku-4-5",
      "openrouter:openai/gpt-4.1-mini",
      "codex:gpt-5.4",
    ]);
    expect(options[0]).toMatchObject({ unavailable: false, availabilityNote: null });
    for (const option of options.slice(1)) {
      expect(option.unavailable).toBe(true);
      expect(option.availabilityNote).toBe("Not available on all selected environments");
    }
    expect(options[2]?.isTextGenerator).toBe(true);
    expect(formatProjectMemoryModelOptionDescription(options[2]!)).toBe(
      "OpenRouter · openai/gpt-4.1-mini · Not available on all selected environments",
    );
  });

  it("requires the same usable provider and model on every target, including pinned models", () => {
    const settings = { projectMemoryModelSelection: createModelSelection(codexId, "gpt-5.4-mini") };
    const targets = resolveMobileSettingsTargets(
      [localId, remoteId].map((environmentId) => makeEnvironment({ environmentId, settings })),
      null,
    );
    const options = (remote: ServerProvider) =>
      buildProjectMemoryModelOptions(
        targets,
        providersMap([
          [localId, [codexProvider]],
          [remoteId, [remote]],
        ]),
        new Map(),
      );
    for (const remote of [
      { ...codexProvider, models: [] },
      { ...codexProvider, driver: claudeProvider.driver },
      { ...codexProvider, enabled: false },
      { ...codexProvider, availability: "unavailable" as const },
      { ...codexProvider, supportsTextGeneration: false },
      {
        ...codexProvider,
        models: codexProvider.models.map((model) => ({ ...model, supportsTextGeneration: false })),
      },
    ]) {
      expect(options(remote).find((option) => option.model === "gpt-5.4-mini")?.unavailable).toBe(
        true,
      );
    }
    const unlisted = { ...codexProvider, models: [] };
    expect(
      buildProjectMemoryModelOptions(
        targets,
        providersMap([
          [localId, [unlisted]],
          [remoteId, [unlisted]],
        ]),
        new Map(),
      ),
    ).toMatchObject([{ id: "codex:gpt-5.4-mini", unavailable: true }]);
  });

  it("accepts a configured custom model across targets without reviving a session-only slug", () => {
    const remote = makeEnvironment({
      environmentId: remoteId,
      settings: {
        providerInstances: {
          [codexId]: {
            driver: codexProvider.driver,
            enabled: true,
            config: { customModels: ["gpt-5.4-mini", "gpt-5.4"] },
          },
        },
      },
    });
    const remoteProvider = {
      ...codexProvider,
      models: [{ ...codexProvider.models[1]!, supportsTextGeneration: false }],
    };
    const options = buildProjectMemoryModelOptions(
      resolveMobileSettingsTargets([makeEnvironment({ environmentId: localId }), remote], null),
      providersMap([
        [localId, [codexProvider]],
        [remoteId, [remoteProvider]],
      ]),
      new Map(),
    );
    expect(options).toMatchObject([
      { model: "gpt-5.4-mini", unavailable: false },
      { model: "gpt-5.4", unavailable: true },
    ]);
  });

  it("checks provider overrides per checkout even when both checkouts share an environment", () => {
    const local = makeEnvironment({
      environmentId: localId,
      settings: {
        projectSettingsOverrides: {
          [projectB]: { providerInstances: { [codexId]: { enabled: false } } },
        },
      },
    });
    const targets = resolveMobileSettingsTargets(
      [local],
      [projectA, projectB].map((id) => ({ environmentId: localId, id })),
    );
    const options = buildProjectMemoryModelOptions(
      targets,
      providersMap([[localId, [codexProvider, claudeProvider]]]),
      new Map(),
    );
    expect(options.map(({ id, unavailable }) => [id, unavailable])).toEqual([
      ["claudeAgent:claude-haiku-4-5", false],
      ["codex:gpt-5.4-mini", true],
      ["codex:gpt-5.4", true],
    ]);
  });

  it("matches a text generator by enabled endpoint and kind even if only one catalog loaded", () => {
    const local = makeEnvironment({
      environmentId: localId,
      settings: { textGenerators: { [customGenId]: generatorConfig } },
    });
    const catalog = new Map([
      [
        textGeneratorModelsKey(localId, customGenId, generatorConfig),
        [{ id: "model", name: "Model" }],
      ],
    ]);
    const option = (remote: TextGeneratorConfig, managed = false) => {
      const other = makeEnvironment({
        environmentId: remoteId,
        settings: { textGenerators: { [customGenId]: remote } },
        ...(managed ? { allowedDrivers: [codexProvider.driver] } : {}),
      });
      return buildProjectMemoryModelOptions(
        resolveMobileSettingsTargets([local, other], null),
        new Map(),
        catalog,
      )[0];
    };
    expect(option({ ...generatorConfig, apiKey: "different" })?.unavailable).toBe(false);
    expect(option({ ...generatorConfig, baseUrl: "https://other.example/v1" })?.unavailable).toBe(
      true,
    );
    expect(option({ ...generatorConfig, kind: "anthropic" })?.unavailable).toBe(true);
    expect(option({ ...generatorConfig, enabled: false })?.unavailable).toBe(true);
    expect(option(generatorConfig, true)?.unavailable).toBe(true);
  });

  it("plans project-scoped vs environment-scoped build calls with capability and permission gating", () => {
    const capableLocal = makeEnvironment({
      environmentId: localId,
      label: "Local",
      settings: { projectMemoryEnabled: true },
      projectMemoryCapability: true,
    });
    const unsupportedRemote = makeEnvironment({
      environmentId: remoteId,
      label: "Remote",
      settings: { projectMemoryEnabled: true },
      projectMemoryCapability: false,
    });

    // Environment scope: omits projectId key completely (`{}`).
    const envTargets = resolveMobileSettingsTargets([capableLocal], null);
    const envState = resolveProjectMemoryBuildState(envTargets, false, new Set([localId]));
    expect(envState.disabledReason).toBeNull();
    expect(envState.calls).toEqual([
      { environmentId: localId, environmentLabel: "Local", projectId: null, input: {} },
    ]);
    expect(Object.hasOwn(envState.calls[0]!.input, "projectId")).toBe(false);

    const overrideOnly = makeEnvironment({
      environmentId: localId,
      projectMemoryCapability: true,
      settings: {
        projectMemoryEnabled: false,
        projectSettingsOverrides: { [projectA]: { projectMemoryEnabled: true } },
      },
    });
    const overrideTargets = resolveMobileSettingsTargets([overrideOnly], null);
    expect(
      resolveProjectMemoryBuildState(overrideTargets, false, new Set([localId])).calls,
    ).toMatchObject([{ environmentId: localId, input: {} }]);
    const otherProject = resolveMobileSettingsTargets(
      [overrideOnly],
      [{ environmentId: localId, id: projectB }],
    );
    expect(resolveProjectMemoryBuildState(otherProject, true, new Set([localId])).calls).toEqual(
      [],
    );

    // Project scope: passes `{ projectId }` for enabled checkouts.
    const projectTargets = resolveMobileSettingsTargets(
      [capableLocal],
      [{ environmentId: localId, id: projectA }],
    );
    const projectState = resolveProjectMemoryBuildState(projectTargets, true, new Set([localId]));
    expect(projectState.calls).toEqual([
      {
        environmentId: localId,
        environmentLabel: "Local",
        projectId: projectA,
        input: { projectId: projectA },
      },
    ]);

    // Unsupported capability blocks build.
    const unsupportedTargets = resolveMobileSettingsTargets([unsupportedRemote], null);
    expect(
      resolveProjectMemoryBuildState(unsupportedTargets, false, new Set([remoteId])),
    ).toMatchObject({
      calls: [],
      disabledReason: "unsupported",
      skippedUnsupportedCount: 1,
    });

    // Missing buildMemory permission blocks build even when server advertises capability.
    expect(resolveProjectMemoryBuildState(envTargets, false, new Set())).toMatchObject({
      calls: [],
      disabledReason: "no-permission",
      skippedUnpermittedCount: 1,
    });

    // Mixed environments: skips unsupported remote and builds capable local.
    const mixedTargets = resolveMobileSettingsTargets(
      [capableLocal, unsupportedRemote],
      [
        { environmentId: localId, id: projectA },
        { environmentId: remoteId, id: projectB },
      ],
    );
    const mixedState = resolveProjectMemoryBuildState(
      mixedTargets,
      true,
      new Set([localId, remoteId]),
    );
    expect(mixedState.disabledReason).toBeNull();
    expect(mixedState.skippedUnsupportedCount).toBe(1);
    expect(mixedState.calls).toHaveLength(1);
    expect(mixedState.calls[0]?.input).toEqual({ projectId: projectA });
  });

  it("summarizes build outcomes across successes, empty runs, interruptions, and failures", () => {
    const emptyResult: ProjectBuildMemoryResult = {
      projects: [],
      totalProcessedThreads: 0,
      totalUpdatedEntries: 0,
      totalSkippedThreads: 0,
      totalFailedThreads: 0,
    };
    const emptySummary = summarizeProjectMemoryBuildOutcomes([
      { environmentLabel: "Local", result: AsyncResult.success(emptyResult) },
    ]);
    expect(formatProjectMemoryBuildCounts(emptySummary)).toBe(
      "No historical threads needed memory updates.",
    );

    const populatedResult: ProjectBuildMemoryResult = {
      projects: [
        {
          projectId: projectA,
          projectTitle: "App",
          processedThreads: 5,
          updatedEntries: 3,
          skippedThreads: 2,
          failedThreads: 0,
        },
      ],
      totalProcessedThreads: 5,
      totalUpdatedEntries: 3,
      totalSkippedThreads: 2,
      totalFailedThreads: 0,
    };
    const error = new ProjectMemoryError({ projectId: projectB, reason: "busy" });
    const mixedSummary = summarizeProjectMemoryBuildOutcomes([
      { environmentLabel: "Local", result: AsyncResult.success(populatedResult) },
      { environmentLabel: "Remote", result: AsyncResult.fail(error) },
      { environmentLabel: "Interrupted", result: AsyncResult.failure(Cause.interrupt()) },
    ]);

    expect(mixedSummary.succeededCalls).toBe(1);
    expect(mixedSummary.interruptedCalls).toBe(1);
    expect(formatProjectMemoryBuildCounts(mixedSummary)).toBe(
      "Updated 3 memory entries (5 processed, 2 skipped).",
    );
    expect(formatProjectMemoryBuildFailures(mixedSummary, false)).toBe(
      `Remote: Memory build is already in progress for project ${projectB}.`,
    );
  });
});
