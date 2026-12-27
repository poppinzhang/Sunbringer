import { readInstanceCustomModels } from "@t3tools/client-runtime/custom-model-editor";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { providerModelKey } from "@t3tools/client-runtime/model-ordering";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  textGeneratorDisplayName,
  textGeneratorModelsKey,
} from "@t3tools/client-runtime/text-generators";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectBuildMemoryInput, ProjectBuildMemoryResult } from "@t3tools/contracts/project";
import {
  type ProviderDriverKind,
  ProviderInstanceId,
  sortProviderInstances,
} from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  resolveReportedProviderEnabled,
  textGeneratorForSelection,
  type TextGeneratorConfig,
  type TextGeneratorModel,
} from "@t3tools/contracts/settings";
import { formatModelSlugName, modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectMemoryModelSelection } from "@t3tools/shared/serverSettings";
import { mSource, msg, part, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { findSelectedModel } from "../../lib/modelOptions";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

interface ProjectMemoryModelOption {
  readonly id: string;
  readonly name: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly providerLabel: string;
  readonly isTextGenerator: boolean;
  readonly availabilityNote: string | null;
  readonly unavailable: boolean;
}

type UniformProjectMemoryModelSelection =
  | { readonly mixed: true; readonly value: null }
  | { readonly mixed: false; readonly value: ModelSelection | null };

interface ProjectMemoryModelDisplay {
  readonly uniform: UniformProjectMemoryModelSelection;
  readonly activeLabel: string;
  readonly defaultOptionDescription: string;
  readonly defaultSelected: boolean;
  readonly pickerValue: string;
  readonly fellBack: boolean;
}

interface ProjectMemoryTextGeneratorTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly id: ProviderInstanceId;
  readonly config: TextGeneratorConfig;
  readonly key: string;
}

interface ProjectMemoryBuildCall {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly projectId: ProjectId | null;
  readonly input: ProjectBuildMemoryInput;
}

type ProjectMemoryBuildDisabledReason = "disabled" | "unsupported" | "no-permission" | null;

interface ProjectMemoryBuildState {
  readonly calls: ReadonlyArray<ProjectMemoryBuildCall>;
  readonly disabledReason: ProjectMemoryBuildDisabledReason;
  readonly skippedUnsupportedCount: number;
  readonly skippedUnpermittedCount: number;
}

interface ProjectMemoryBuildCallOutcome {
  readonly environmentLabel: string;
  readonly result: AtomCommandResult<ProjectBuildMemoryResult, unknown>;
}

export interface ProjectMemoryBuildSummary {
  readonly projectCount: number;
  readonly processedThreads: number;
  readonly updatedEntries: number;
  readonly skippedThreads: number;
  readonly failedThreads: number;
  readonly succeededCalls: number;
  readonly interruptedCalls: number;
  readonly failures: ReadonlyArray<{
    readonly environmentLabel: string;
    readonly message: string;
  }>;
}

function sameNullableModelSelection(
  left: ModelSelection | null,
  right: ModelSelection | null,
): boolean {
  if (left === null || right === null) return left === right;
  return modelSelectionsEqual(left, right);
}

function uniformProjectMemoryModelSelection(
  targets: readonly Pick<ScopedMobileSettingsTarget, "settings">[],
): UniformProjectMemoryModelSelection {
  const reference = targets[0];
  if (!reference) return { mixed: true, value: null };
  const value = reference.settings.projectMemoryModelSelection;
  return targets.every((target) =>
    sameNullableModelSelection(target.settings.projectMemoryModelSelection, value),
  )
    ? { mixed: false, value }
    : { mixed: true, value: null };
}

function resolveModelLabelAndProvider(
  selection: ModelSelection,
  targets: readonly ScopedMobileSettingsTarget[],
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
  resolve: MessageResolver,
  generatorCatalogByKey?: ReadonlyMap<string, ReadonlyArray<TextGeneratorModel>>,
): { readonly modelLabel: string; readonly providerLabel: string; readonly resolvedSlug: string } {
  for (const target of targets) {
    const generator = textGeneratorForSelection(target.settings, selection.instanceId);
    if (generator !== undefined) {
      const key = textGeneratorModelsKey(
        target.environment.environmentId,
        selection.instanceId,
        generator,
      );
      const found = generatorCatalogByKey
        ?.get(key)
        ?.find((candidate) => candidate.id === selection.model);
      return {
        modelLabel: found?.name ?? selection.model,
        providerLabel: textGeneratorDisplayName(generator, resolve),
        resolvedSlug: selection.model,
      };
    }
    const provider = providersByEnvironment
      .get(target.environment.environmentId)
      ?.find((candidate) => candidate.instanceId === selection.instanceId);
    if (provider !== undefined) {
      const found = findSelectedModel(provider, selection.model);
      return {
        modelLabel: found?.name ?? formatModelSlugName(selection.model),
        providerLabel: resolveProviderInstanceDisplayName(provider),
        resolvedSlug: found?.slug ?? selection.model,
      };
    }
    const configured = target.settings.providerInstances[selection.instanceId];
    if (configured !== undefined) {
      return {
        modelLabel: formatModelSlugName(selection.model),
        providerLabel: resolveProviderInstanceDisplayName({
          instanceId: selection.instanceId,
          driver: configured.driver,
          ...(configured.displayName ? { displayName: configured.displayName } : {}),
        }),
        resolvedSlug: selection.model,
      };
    }
  }
  return {
    modelLabel: formatModelSlugName(selection.model),
    providerLabel: selection.instanceId,
    resolvedSlug: selection.model,
  };
}

function formatProjectMemorySelectionLabel(
  selection: ModelSelection,
  targets: readonly ScopedMobileSettingsTarget[],
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
  resolve: MessageResolver = mSource,
  generatorCatalogByKey?: ReadonlyMap<string, ReadonlyArray<TextGeneratorModel>>,
): string {
  const { modelLabel, providerLabel } = resolveModelLabelAndProvider(
    selection,
    targets,
    providersByEnvironment,
    resolve,
    generatorCatalogByKey,
  );
  return providerLabel && providerLabel !== modelLabel
    ? `${modelLabel} · ${providerLabel}`
    : modelLabel;
}

export function resolveProjectMemoryModelDisplay(
  targets: readonly ScopedMobileSettingsTarget[],
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
  resolve: MessageResolver = mSource,
  generatorCatalogByKey?: ReadonlyMap<string, ReadonlyArray<TextGeneratorModel>>,
): ProjectMemoryModelDisplay {
  const uniform = uniformProjectMemoryModelSelection(targets);
  const firstDefault = targets[0]?.settings.textGenerationModelSelection ?? null;
  const allDefaultsSame =
    firstDefault !== null &&
    targets.every((target) =>
      sameNullableModelSelection(target.settings.textGenerationModelSelection, firstDefault),
    );
  const defaultModelLabel =
    allDefaultsSame && firstDefault !== null
      ? formatProjectMemorySelectionLabel(
          firstDefault,
          targets,
          providersByEnvironment,
          resolve,
          generatorCatalogByKey,
        )
      : null;
  const defaultOptionDescription =
    defaultModelLabel === null
      ? resolve(msg("Uses each environment’s text generation model."))
      : resolve(msg`Currently ${{ model: defaultModelLabel }}`);

  if (uniform.mixed) {
    return {
      uniform,
      activeLabel: resolve(msg({ context: "values differ across targets" })`Mixed`),
      defaultOptionDescription,
      defaultSelected: false,
      pickerValue: "",
      fellBack: false,
    };
  }

  if (uniform.value === null) {
    return {
      uniform,
      activeLabel:
        defaultModelLabel === null
          ? resolve(msg("Text generation model (default)"))
          : resolve(msg`Text generation model (default): ${{ model: defaultModelLabel }}`),
      defaultOptionDescription,
      defaultSelected: true,
      pickerValue: "",
      fellBack: false,
    };
  }

  const pinned = uniform.value;
  const resolvedSelections = targets.map((target) =>
    resolveProjectMemoryModelSelection(
      target.settings,
      providersByEnvironment.get(target.environment.environmentId),
      target.projectId,
    ),
  );
  const pinnedDetails = resolveModelLabelAndProvider(
    pinned,
    targets,
    providersByEnvironment,
    resolve,
    generatorCatalogByKey,
  );
  const pinnedLabel = formatProjectMemorySelectionLabel(
    pinned,
    targets,
    providersByEnvironment,
    resolve,
    generatorCatalogByKey,
  );
  const pickerValue = providerModelKey(pinned.instanceId, pinnedDetails.resolvedSlug);
  const allMatchPinned = resolvedSelections.every((selection) =>
    sameNullableModelSelection(selection, pinned),
  );

  if (allMatchPinned) {
    return {
      uniform,
      activeLabel: pinnedLabel,
      defaultOptionDescription,
      defaultSelected: false,
      pickerValue,
      fellBack: false,
    };
  }

  const firstResolved = resolvedSelections[0] ?? null;
  const allResolvedSame =
    firstResolved !== null &&
    resolvedSelections.every((selection) => sameNullableModelSelection(selection, firstResolved));
  const activeLabel =
    allResolvedSame && firstResolved !== null
      ? resolve(
          msg`Using ${{ model: formatProjectMemorySelectionLabel(firstResolved, targets, providersByEnvironment, resolve, generatorCatalogByKey) }} (${{ pinned: pinnedLabel }} unavailable)`,
        )
      : resolve(
          msg`Falling back to text generation model (${{ pinned: pinnedLabel }} unavailable)`,
        );

  return {
    uniform,
    activeLabel,
    defaultOptionDescription,
    defaultSelected: false,
    pickerValue,
    fellBack: true,
  };
}

function allowsTextGenerators(target: ScopedMobileSettingsTarget): boolean {
  // The server drops text generators when managed policy enforces a provider allow-list.
  return (
    target.environment.serverConfig.managedPolicy?.limits?.providers?.allowedDrivers === undefined
  );
}

export function collectProjectMemoryTextGeneratorTargets(
  targets: readonly ScopedMobileSettingsTarget[],
  writableEnvironmentIds: ReadonlySet<EnvironmentId>,
): ReadonlyArray<ProjectMemoryTextGeneratorTarget> {
  const seen = new Set<string>();
  const collected: ProjectMemoryTextGeneratorTarget[] = [];
  for (const target of targets) {
    const { environment } = target;
    if (!writableEnvironmentIds.has(environment.environmentId)) continue;
    if (!allowsTextGenerators(target)) continue;
    for (const [rawId, config] of Object.entries(target.settings.textGenerators)) {
      if (!config.enabled) continue;
      const id = ProviderInstanceId.make(rawId);
      const key = textGeneratorModelsKey(environment.environmentId, id, config);
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        id,
        config,
        key,
      });
    }
  }
  return collected;
}

function isEligibleTextGenerationProvider(
  target: ScopedMobileSettingsTarget,
  provider: ServerProvider,
): boolean {
  const { projectId, settings } = target;
  const projectEnabled =
    projectId !== null &&
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]?.enabled;
  return (
    !Object.hasOwn(settings.textGenerators, provider.instanceId) &&
    isManagedDriverAllowed(target.environment.serverConfig.managedPolicy, provider.driver) &&
    isProviderTextGenerationCapable(provider) &&
    isProviderAvailable(provider) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    (provider.enabled || projectEnabled === true) &&
    resolveReportedProviderEnabled(settings, projectId, provider)
  );
}

export function buildProjectMemoryModelOptions(
  targets: readonly ScopedMobileSettingsTarget[],
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
  generatorCatalogByKey: ReadonlyMap<string, ReadonlyArray<TextGeneratorModel>>,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ProjectMemoryModelOption> {
  type Candidate = Omit<ProjectMemoryModelOption, "unavailable" | "availabilityNote">;
  const byId = new Map<string, Candidate>();
  // Checkouts on one environment can have different provider overrides.
  const providerModelsByTarget: Map<string, ProviderDriverKind>[] = [];
  const sharedGenerators = new Set<ProviderInstanceId>();
  for (const target of targets) {
    const modelDrivers = new Map<string, ProviderDriverKind>();
    providerModelsByTarget.push(modelDrivers);
    const { environment, settings } = target;
    const providers = sortProviderInstances(
      providersByEnvironment.get(environment.environmentId) ?? [],
      settings.providerInstanceOrder,
    );
    for (const provider of providers) {
      if (!isEligibleTextGenerationProvider(target, provider)) continue;
      const providerLabel = resolveProviderInstanceDisplayName(provider);
      const preferences = settings.providerModelPreferences?.[provider.instanceId];
      const hiddenModels = new Set(preferences?.hiddenModels ?? []);
      const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
      const models: Pick<ServerProviderModel, "slug" | "name">[] = provider.models.filter(
        (model) =>
          model.supportsTextGeneration !== false &&
          (model.isCustom || !hiddenModels.has(model.slug)),
      );
      const instance = settings.providerInstances[provider.instanceId];
      const custom = instance && readInstanceCustomModels(instance);
      if (custom?.length) {
        const reported = new Set(provider.models.map((model) => model.slug));
        models.push(...custom.filter((model) => !reported.has(model.slug)));
      }
      if (order.size > 0) {
        models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
      }
      for (const model of models) {
        const id = providerModelKey(provider.instanceId, model.slug);
        modelDrivers.set(id, provider.driver);
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          instanceId: provider.instanceId,
          model: model.slug,
          name: model.name,
          providerLabel,
          isTextGenerator: false,
        });
      }
    }

    if (!allowsTextGenerators(target)) continue;
    for (const [rawId, config] of Object.entries(settings.textGenerators)) {
      if (!config.enabled) continue;
      const instanceId = ProviderInstanceId.make(rawId);
      // A shared endpoint needs only one loaded catalog, even with different credentials.
      if (
        target === targets[0] &&
        targets.every((other) => {
          const generator = textGeneratorForSelection(other.settings, instanceId);
          return (
            allowsTextGenerators(other) &&
            generator?.enabled &&
            generator.kind === config.kind &&
            generator.baseUrl === config.baseUrl
          );
        })
      ) {
        sharedGenerators.add(instanceId);
      }
      const providerLabel = textGeneratorDisplayName(config, resolve);
      const key = textGeneratorModelsKey(environment.environmentId, instanceId, config);
      for (const model of generatorCatalogByKey.get(key) ?? []) {
        const id = providerModelKey(instanceId, model.id);
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          instanceId,
          model: model.id,
          name: model.name,
          providerLabel,
          isTextGenerator: true,
        });
      }
    }
  }

  const uniform = uniformProjectMemoryModelSelection(targets);
  if (!uniform.mixed && uniform.value !== null) {
    const pinned = uniform.value;
    const details = resolveModelLabelAndProvider(
      pinned,
      targets,
      providersByEnvironment,
      resolve,
      generatorCatalogByKey,
    );
    const pinnedId = providerModelKey(pinned.instanceId, details.resolvedSlug);
    if (!byId.has(pinnedId)) {
      const isGenerator = targets.some(
        (target) => textGeneratorForSelection(target.settings, pinned.instanceId) !== undefined,
      );
      byId.set(pinnedId, {
        id: pinnedId,
        name: details.modelLabel,
        instanceId: pinned.instanceId,
        model: details.resolvedSlug,
        providerLabel: details.providerLabel,
        isTextGenerator: isGenerator,
      });
    }
  }

  const available: ProjectMemoryModelOption[] = [];
  const unavailable: ProjectMemoryModelOption[] = [];
  const availabilityNote =
    targets.length <= 1
      ? resolve(msg("Unavailable"))
      : targets[0]?.projectId !== null
        ? resolve(msg("Not available in all selected checkouts"))
        : resolve(msg("Not available on all selected environments"));
  for (const option of byId.values()) {
    const driver = providerModelsByTarget[0]?.get(option.id);
    const supported = option.isTextGenerator
      ? sharedGenerators.has(option.instanceId)
      : driver !== undefined &&
        providerModelsByTarget.every((models) => models.get(option.id) === driver);
    if (supported) {
      available.push({ ...option, unavailable: false, availabilityNote: null });
    } else {
      unavailable.push({ ...option, unavailable: true, availabilityNote });
    }
  }
  return [...available, ...unavailable];
}

export function formatProjectMemoryModelOptionDescription(
  option: ProjectMemoryModelOption,
): string {
  return [
    option.providerLabel,
    option.model !== option.name ? option.model : null,
    option.availabilityNote,
  ]
    .filter((segment): segment is string => Boolean(segment))
    .join(" · ");
}

export function hasMemoryToBuild({ projectId, settings }: ScopedMobileSettingsTarget): boolean {
  return (
    settings.projectMemoryEnabled ||
    (projectId === null &&
      Object.values(settings.projectSettingsOverrides).some(
        (entry) => entry.projectMemoryEnabled === true,
      ))
  );
}

export function resolveProjectMemoryBuildState(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
  buildableEnvironmentIds: ReadonlySet<EnvironmentId>,
): ProjectMemoryBuildState {
  const candidateTargets: ScopedMobileSettingsTarget[] = [];
  if (projectSelected) {
    for (const target of targets) {
      if (target.projectId !== null && hasMemoryToBuild(target)) {
        candidateTargets.push(target);
      }
    }
  } else {
    const seenEnvironments = new Set<EnvironmentId>();
    for (const target of targets) {
      const { environmentId } = target.environment;
      if (seenEnvironments.has(environmentId)) continue;
      seenEnvironments.add(environmentId);
      if (hasMemoryToBuild(target)) {
        candidateTargets.push(target);
      }
    }
  }

  if (candidateTargets.length === 0) {
    return {
      calls: [],
      disabledReason: "disabled",
      skippedUnsupportedCount: 0,
      skippedUnpermittedCount: 0,
    };
  }

  const capableTargets = candidateTargets.filter(
    (target) => target.environment.serverConfig.environment.capabilities.projectMemory === true,
  );
  const skippedUnsupportedCount = candidateTargets.length - capableTargets.length;
  if (capableTargets.length === 0) {
    return {
      calls: [],
      disabledReason: "unsupported",
      skippedUnsupportedCount,
      skippedUnpermittedCount: 0,
    };
  }

  const permittedTargets = capableTargets.filter((target) =>
    buildableEnvironmentIds.has(target.environment.environmentId),
  );
  const skippedUnpermittedCount = capableTargets.length - permittedTargets.length;
  if (permittedTargets.length === 0) {
    return {
      calls: [],
      disabledReason: "no-permission",
      skippedUnsupportedCount,
      skippedUnpermittedCount,
    };
  }

  const calls = permittedTargets.map((target): ProjectMemoryBuildCall => ({
    environmentId: target.environment.environmentId,
    environmentLabel: target.environment.label,
    projectId: projectSelected ? target.projectId : null,
    input: projectSelected && target.projectId !== null ? { projectId: target.projectId } : {},
  }));

  return {
    calls,
    disabledReason: null,
    skippedUnsupportedCount,
    skippedUnpermittedCount,
  };
}

export function summarizeProjectMemoryBuildOutcomes(
  outcomes: ReadonlyArray<ProjectMemoryBuildCallOutcome>,
  resolve: MessageResolver = mSource,
): ProjectMemoryBuildSummary {
  let projectCount = 0;
  let processedThreads = 0;
  let updatedEntries = 0;
  let skippedThreads = 0;
  let failedThreads = 0;
  let succeededCalls = 0;
  let interruptedCalls = 0;
  const failures: Array<{ readonly environmentLabel: string; readonly message: string }> = [];

  for (const outcome of outcomes) {
    const { result } = outcome;
    if (result._tag === "Success") {
      succeededCalls += 1;
      projectCount += result.value.projects.length;
      processedThreads += result.value.totalProcessedThreads;
      updatedEntries += result.value.totalUpdatedEntries;
      skippedThreads += result.value.totalSkippedThreads;
      failedThreads += result.value.totalFailedThreads;
      continue;
    }
    if (isAtomCommandInterrupted(result)) {
      interruptedCalls += 1;
      continue;
    }
    const cause = squashAtomCommandFailure(result);
    const message =
      errorDisplayMessage(cause, resolve) ??
      (cause instanceof Error ? cause.message : null) ??
      resolve(msg("Could not build historical session memory."));
    failures.push({ environmentLabel: outcome.environmentLabel, message });
  }

  return {
    projectCount,
    processedThreads,
    updatedEntries,
    skippedThreads,
    failedThreads,
    succeededCalls,
    interruptedCalls,
    failures,
  };
}

export function formatProjectMemoryBuildCounts(
  summary: ProjectMemoryBuildSummary,
  resolve: MessageResolver = mSource,
): string {
  if (
    summary.processedThreads === 0 &&
    summary.updatedEntries === 0 &&
    summary.skippedThreads === 0 &&
    summary.failedThreads === 0
  ) {
    return resolve(msg("No historical threads needed memory updates."));
  }
  if (summary.failedThreads > 0) {
    return resolve(
      msg`${plural(
        { updated: summary.updatedEntries },
        {
          one: part`Updated ${{ updated: summary.updatedEntries }} memory entry (${{ processed: summary.processedThreads }} processed, ${{ skipped: summary.skippedThreads }} skipped, ${{ failed: summary.failedThreads }} failed).`,
          other: part`Updated ${{ updated: summary.updatedEntries }} memory entries (${{ processed: summary.processedThreads }} processed, ${{ skipped: summary.skippedThreads }} skipped, ${{ failed: summary.failedThreads }} failed).`,
        },
      )}`,
    );
  }
  if (summary.skippedThreads > 0) {
    return resolve(
      msg`${plural(
        { updated: summary.updatedEntries },
        {
          one: part`Updated ${{ updated: summary.updatedEntries }} memory entry (${{ processed: summary.processedThreads }} processed, ${{ skipped: summary.skippedThreads }} skipped).`,
          other: part`Updated ${{ updated: summary.updatedEntries }} memory entries (${{ processed: summary.processedThreads }} processed, ${{ skipped: summary.skippedThreads }} skipped).`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${plural(
      { updated: summary.updatedEntries },
      {
        one: part`Updated ${{ updated: summary.updatedEntries }} memory entry (${{ processed: summary.processedThreads }} processed).`,
        other: part`Updated ${{ updated: summary.updatedEntries }} memory entries (${{ processed: summary.processedThreads }} processed).`,
      },
    )}`,
  );
}

export function formatProjectMemoryBuildFailures(
  summary: ProjectMemoryBuildSummary,
  singleEnvironment: boolean,
): string | null {
  if (summary.failures.length === 0) return null;
  return [
    ...new Set(
      summary.failures.map((failure) =>
        singleEnvironment ? failure.message : `${failure.environmentLabel}: ${failure.message}`,
      ),
    ),
  ].join("\n");
}
