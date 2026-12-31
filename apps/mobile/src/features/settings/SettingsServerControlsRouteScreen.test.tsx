import { textGeneratorModelsKey } from "@t3tools/client-runtime/text-generators";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectMemoryError, type ProjectBuildMemoryResult } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type TextGeneratorModel } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorktreeTexts } from "./useWorktreeTexts";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    worktree: { texts: null as WorktreeTexts | null },
    selects: new Map<string, (id: string) => void>(),
    updateSettings: vi.fn(),
    buildMemory: vi.fn(),
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    readOnly: new Set<string>(),
    buildableDenied: new Set<string>(),
    providersByEnvironment: new Map<string, ReadonlyArray<ServerProvider>>(),
    generatorModelsByKey: new Map<string, ReadonlyArray<TextGeneratorModel>>(),
    projectSelected: false,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (value: string) => void;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (typeof atom === "object" && atom !== null && "__kind" in atom) {
      const tagged = atom as {
        readonly __kind: "generatorCatalog";
        readonly keys: readonly string[];
      };
      if (tagged.__kind === "generatorCatalog") {
        return tagged.keys.map((key) =>
          AsyncResult.success(mocks.generatorModelsByKey.get(key) ?? []),
        );
      }
    }
    if (Atom.isAtom(atom)) {
      const registry = AtomRegistry.make();
      try {
        return registry.get(atom);
      } finally {
        registry.dispose();
      }
    }
    return AsyncResult.success({});
  },
  useAtomSet: () => () => {},
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    buildMemory: {
      __command: "buildMemory",
      label: "environment-data:projects:build-memory",
      permissionAtom: (environmentId: string) =>
        Atom.make(() => !mocks.buildableDenied.has(environmentId)),
    },
  },
}));
vi.mock("./textGenerators", () => ({
  textGeneratorModels: {
    catalogAtom: (keysJson: string) => ({
      __kind: "generatorCatalog",
      keys: JSON.parse(keysJson) as string[],
    }),
  },
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button data-row="list" disabled={disabled} onClick={onPress}>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
    </button>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    description,
    problem,
    loading,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    problem?: string;
    loading?: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      data-row="action"
      aria-busy={loading}
      disabled={Boolean(disabled || loading)}
      onClick={onPress}
    >
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
      {problem ? <span role="alert">{problem}</span> : null}
    </button>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Children }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div role="dialog" aria-label={title}>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/SheetFormScrollView", () => ({ SheetFormScrollView: Children }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerList", () => ({ IssueTrackerList: () => null }));
vi.mock("./components/SourceControlAccounts", () => ({ ProjectAccountSection: () => null }));
vi.mock("./components/VersionControlSection", () => ({ VersionControlSection: () => null }));
vi.mock("./components/SourceControlProviderList", () => ({
  SourceControlProviderList: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter((environmentId) => !mocks.readOnly.has(environmentId)),
    ),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    updateSettings: { __command: "updateSettings" },
    providersValueAtom: (environmentId: string) =>
      Atom.make(() => mocks.providersByEnvironment.get(environmentId) ?? []),
    settingsValueAtom: () => null,
  },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly __command?: string }) =>
    command?.__command === "buildMemory" ? mocks.buildMemory : mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  RUNTIME_MODE_CHOICES: [],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/SourceControlWritingSections", () => ({
  SourceControlWritingSections: () => null,
}));
vi.mock("./components/SettingSwitch", () => ({ SettingSwitch: () => null }));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("./InstructionsSheet", () => ({ InstructionsSheet: () => null }));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    description,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    selected: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} disabled={disabled} onClick={onPress}>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
    </button>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./AutoDispatchSettingsSections", () => ({ AutoDispatchSettingsSections: () => null }));
vi.mock("../../components/ui/ScopedSwitchRow", () => ({
  ScopedSwitchRow: (props: {
    label: string;
    state: { value: boolean; disabled: boolean };
    onChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      disabled={props.state.disabled}
      onClick={() => props.onChange(!props.state.value)}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("./ModelSetting", () => ({ ModelSettingRow: () => null }));
vi.mock("./TextSetting", () => ({ TextSettingRow: () => null, TextSettingSheet: () => null }));
vi.mock("./WorktreeSettings", () => ({
  BRANCH_NAMING_CHOICES: [{ mode: "custom", label: "Custom", description: "" }],
  BranchNamesSection: (props: { children: ReactNode; texts: WorktreeTexts }) => {
    mocks.worktree.texts = props.texts;
    return props.children;
  },
  WorktreeCleanupSection: () => null,
  WorktreeLocationRow: () => null,
}));
vi.mock("./components/SettingsSelectRow", () => ({
  SettingsSelectRow: (props: { label: string; onSelect: (id: string) => void }) => {
    mocks.selects.set(props.label, props.onSelect);
    return null;
  },
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: mocks.targets,
    projectGroups: [
      {
        key: "project",
        label: "Project",
        members: mocks.targets.flatMap(({ environmentId }) =>
          ["project", "second-checkout"].map((id) => ({
            project: { environmentId, id, workspaceRoot: `/work/${id}` },
          })),
        ),
      },
    ],
    selectedProjectKey: mocks.projectSelected ? "project" : null,
  }),
}));

import {
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      providers: [],
      environment: {
        capabilities: {
          projectSettingsOverrides: true,
          threadAutoSettlement: true,
          projectMemory: true,
        },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.projectSelected = false;
  mocks.readOnly = new Set();
  mocks.buildableDenied = new Set();
  mocks.providersByEnvironment = new Map();
  mocks.generatorModelsByKey = new Map();
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  mocks.buildMemory.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends text saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    await act(async () => mocks.selects.get("Naming")!("custom"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("Use issue IDs."));
    act(() => mocks.worktree.texts!.save());
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  it("holds auto-settle changes until a pending project override write settles", async () => {
    mocks.projectSelected = true;
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const toggle = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
        (button) => button.textContent === label,
      )!;

    await act(async () => toggle("Agent browser access").click());
    await act(async () => toggle("Merged threads").click());

    // Both rewrite the whole project override, so a second write planned now would drop the first.
    expect(mocks.updateSettings).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(AsyncResult.success(undefined)));
  });

  // regression: #18381 branch naming text saves when you leave the screen
  it("saves everything typed in one patch when the screen closes", async () => {
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    act(() => mocks.worktree.texts!.field("branchNamePrefix").setText("feat/"));
    act(() => mocks.worktree.texts!.field("branchNameInstructions").setText("New rules."));
    await act(async () => root.unmount());
    root = createRoot(container);

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { branchNamePrefix: "feat/", branchNameInstructions: "New rules." } },
    });
  });

  it("disables auto-settle when a selected environment cannot save settings", () => {
    const remote = environment("remote", "Remote");
    // Auto-settle rows skip a server without auto-settlement, but the page still saves to it.
    remote.serverConfig.environment.capabilities.threadAutoSettlement = false;
    mocks.targets = [environment("local", "Local"), remote];
    mocks.readOnly = new Set(["remote"]);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const autoSettle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Merged threads",
    )!;
    expect(autoSettle.disabled).toBe(true);
  });

  it("distinguishes approvals for the same tool in two checkouts on one environment", async () => {
    const remote = environment("remote", "Remote");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const second = { ...approval, projectId: ProjectId.make("second-checkout") };
    remote.serverConfig.settings.codexMcpToolApprovals = [approval, second];
    mocks.targets = [environment("local", "Local"), remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sunbringer tools, 2 always allowed"]',
    )!;
    expect(container.textContent).not.toContain("delegate_task");
    act(() => header.click());
    const revoke = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke approval for delegate_task · /work/second-checkout · Codex · Remote"]',
    )!;
    await act(async () => revoke.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [second] } },
    });
  });

  it("resets only visible approvals in one write per environment", async () => {
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const delegate = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code-direct",
      tool: "delegate_task",
    } as const;
    const schedule = { ...delegate, server: "t3-code", tool: "schedule_task" } as const;
    local.serverConfig.settings.codexMcpToolApprovals = [
      delegate,
      schedule,
      { ...delegate, projectId: ProjectId.make("another-project") },
    ];
    remote.serverConfig.settings.codexMcpToolApprovals = [schedule];
    mocks.targets = [local, remote];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    const header = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sunbringer tools, 3 always allowed"]',
    )!;
    act(() => header.click());
    const reset = container.querySelector<HTMLButtonElement>('button[aria-label="Reset all"]')!;
    await act(async () => reset.click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "local",
      input: { patch: { revokeCodexMcpToolApprovals: [delegate, schedule] } },
    });
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: "remote",
      input: { patch: { revokeCodexMcpToolApprovals: [schedule] } },
    });
  });

  it("clears project memory overrides when resetting Threads project defaults", async () => {
    const local = environment("local", "Local");
    local.serverConfig.settings.projectSettingsOverrides = {
      [ProjectId.make("project")]: {
        projectMemoryEnabled: true,
        projectMemoryModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
        defaultAutoPull: true,
      },
    };
    mocks.targets = [local];
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Cross-session project memory",
    );
    expect(toggle).toBeDefined();

    const clearButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Use defaults",
    )!;
    await act(async () => clearButton.click());

    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: {
        patch: {
          projectSettingsOverrides: {
            project: { defaultAutoPull: true },
            "second-checkout": null,
          },
        },
      },
    });
  });

  function setupMemoryModels() {
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const openRouterId = ProviderInstanceId.make("openrouter");
    const generatorConfig = {
      kind: "openaiCompatible" as const,
      label: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "redacted",
      enabled: true,
    };
    mocks.providersByEnvironment.set("local", [
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: "claude-haiku-4-5",
            name: "Claude Haiku 4.5",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ]);
    mocks.generatorModelsByKey.set(
      textGeneratorModelsKey(EnvironmentId.make("local"), openRouterId, generatorConfig),
      [{ id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
    );
    return { codexId, claudeId, openRouterId, generatorConfig };
  }

  it("keeps the picker open without saving incompatible models and writes a shared model to both servers", async () => {
    const { codexId, openRouterId, generatorConfig } = setupMemoryModels();
    const local = environment("local", "Local");
    const remote = environment("remote", "Remote");
    const otherGenerator = { ...generatorConfig, baseUrl: "https://other.example/v1" };
    local.serverConfig.settings.projectMemoryEnabled = true;
    remote.serverConfig.settings.projectMemoryEnabled = true;
    local.serverConfig.settings.textGenerators = { [openRouterId]: generatorConfig };
    remote.serverConfig.settings.textGenerators = { [openRouterId]: otherGenerator };
    mocks.providersByEnvironment.set(
      "remote",
      mocks.providersByEnvironment
        .get("local")!
        .filter((provider) => provider.instanceId === codexId),
    );
    mocks.generatorModelsByKey.set(
      textGeneratorModelsKey(EnvironmentId.make("remote"), openRouterId, otherGenerator),
      [{ id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
    );
    mocks.targets = [local, remote];
    act(() => root.render(<SettingsThreadsRouteScreen />));
    act(() => container.querySelector<HTMLButtonElement>('[data-row="list"]')!.click());
    const radio = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="radio"]')].find(
        (button) => button.firstElementChild?.textContent === label,
      )!;
    for (const label of ["Claude Haiku 4.5", "Gemini 2.5 Flash"]) {
      const unavailable = radio(label);
      expect(unavailable.disabled).toBe(true);
      await act(async () => unavailable.click());
      expect(mocks.updateSettings).not.toHaveBeenCalled();
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    }
    await act(async () => radio("GPT-5.4 Mini").click());
    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    for (const environmentId of ["local", "remote"]) {
      expect(mocks.updateSettings).toHaveBeenCalledWith({
        environmentId,
        input: {
          patch: { projectMemoryModelSelection: createModelSelection(codexId, "gpt-5.4-mini") },
        },
      });
    }
  });

  it("builds only environments with enabled project overrides when defaults are off", async () => {
    const remote = environment("remote", "Remote");
    remote.serverConfig.settings.projectSettingsOverrides = {
      [ProjectId.make("project")]: { projectMemoryEnabled: true },
    };
    mocks.targets = [environment("local", "Local"), remote];
    mocks.buildMemory.mockResolvedValue(
      AsyncResult.success({
        projects: [],
        totalProcessedThreads: 2,
        totalUpdatedEntries: 1,
        totalSkippedThreads: 0,
        totalFailedThreads: 1,
      }),
    );
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.querySelector('[data-row="list"]')).toBeNull();
    const build = container.querySelector<HTMLButtonElement>('[data-row="action"]')!;
    expect(build).not.toBeNull();
    await act(async () => build.click());
    expect(mocks.buildMemory).toHaveBeenCalledExactlyOnceWith({
      environmentId: "remote",
      input: {},
    });
    expect(mocks.alert).toHaveBeenCalledWith(
      "Session memory partly built",
      "Updated 1 memory entry (2 processed, 0 skipped, 1 failed).",
    );
  });

  it("toggles project memory, picks a provider or text generator or default model, and gates buildMemory", async () => {
    const { codexId, claudeId, openRouterId, generatorConfig } = setupMemoryModels();

    // Off: hides Memory model and Build historical session memory rows.
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.querySelector('[data-row="list"]')).toBeNull();
    expect(container.querySelector('[data-row="action"]')).toBeNull();
    const memoryToggle = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === "Cross-session project memory",
    )!;
    await act(async () => memoryToggle.click());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: { patch: { projectMemoryEnabled: true } },
    });

    // On: shows model picker (provider + text generator + null default) and runs environment-scoped buildMemory.
    const local = environment("local", "Local");
    local.serverConfig.settings.projectMemoryEnabled = true;
    local.serverConfig.settings.projectMemoryModelSelection = createModelSelection(
      claudeId,
      "claude-haiku-4-5",
    );
    local.serverConfig.settings.textGenerationModelSelection = createModelSelection(
      codexId,
      "gpt-5.4-mini",
    );
    local.serverConfig.settings.textGenerators = { [openRouterId]: generatorConfig };
    mocks.targets = [local];
    act(() => root.render(<SettingsThreadsRouteScreen key="enabled" />));

    const modelRow = container.querySelector<HTMLButtonElement>('[data-row="list"]')!;
    expect(modelRow.textContent).toContain("Claude Haiku 4.5 · Claude");
    act(() => modelRow.click());
    const dialog = container.querySelector('[role="dialog"]')!;
    const geminiRadio = [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (radio) => radio.textContent?.includes("Gemini 2.5 Flash"),
    )!;
    await act(async () => geminiRadio.click());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: {
          projectMemoryModelSelection: createModelSelection(
            openRouterId,
            "google/gemini-2.5-flash",
          ),
        },
      },
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Pick default -> writes null.
    act(() => modelRow.click());
    const defaultRadio = [
      ...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="radio"]'),
    ].find((radio) => radio.textContent?.includes("Text generation model (default)"))!;
    await act(async () => defaultRadio.click());
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: { patch: { projectMemoryModelSelection: null } },
    });

    // Environment-scoped buildMemory sends `{}` and reports counts + alert.
    const pending = Promise.withResolvers<AsyncResult.Success<ProjectBuildMemoryResult>>();
    mocks.buildMemory.mockReturnValueOnce(pending.promise);
    const buildButton = () => container.querySelector<HTMLButtonElement>('[data-row="action"]')!;
    await act(async () => buildButton().click());
    expect(mocks.buildMemory).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: {},
    });
    expect(buildButton().getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      pending.resolve(
        AsyncResult.success({
          projects: [],
          totalProcessedThreads: 4,
          totalUpdatedEntries: 2,
          totalSkippedThreads: 1,
          totalFailedThreads: 0,
        }),
      );
      await pending.promise;
    });
    expect(buildButton().textContent).toContain(
      "Updated 2 memory entries (4 processed, 1 skipped).",
    );
    expect(mocks.alert).toHaveBeenCalledWith(
      "Historical session memory built",
      "Updated 2 memory entries (4 processed, 1 skipped).",
    );

    // Project-scoped buildMemory sends `{ projectId }` and surfaces failures.
    mocks.buildMemory.mockReset();
    mocks.alert.mockReset();
    mocks.buildMemory.mockResolvedValue(
      AsyncResult.fail(new ProjectMemoryError({ reason: "generation-failed" })),
    );
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen key="project" />));
    await act(async () => buildButton().click());
    expect(mocks.buildMemory).toHaveBeenCalledWith({
      environmentId: "local",
      input: { projectId: "project" },
    });
    expect(mocks.buildMemory).toHaveBeenCalledWith({
      environmentId: "local",
      input: { projectId: "second-checkout" },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Failed to generate memory for projects.",
    );

    // Missing buildMemory permission disables the button.
    mocks.buildableDenied = new Set(["local"]);
    act(() => root.render(<SettingsThreadsRouteScreen key="denied" />));
    expect(buildButton().disabled).toBe(true);
    expect(buildButton().textContent).toContain("You do not have permission");

    // Missing server capability disables the button with upgrade notice.
    mocks.buildableDenied = new Set();
    local.serverConfig.environment.capabilities.projectMemory = false;
    act(() => root.render(<SettingsThreadsRouteScreen key="unsupported" />));
    expect(buildButton().disabled).toBe(true);
    expect(buildButton().textContent).toContain("Update this environment");
  });
});
