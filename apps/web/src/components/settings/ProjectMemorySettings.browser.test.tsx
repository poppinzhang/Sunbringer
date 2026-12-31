import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ProjectBuildMemoryResult, ProjectMemoryError } from "@t3tools/contracts/project";
import { ServerConfig } from "@t3tools/contracts/server";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import "../../index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { toastManager } from "../ui/toast";
import { ProjectMemorySettings } from "./ProjectMemorySettings";
import type { SettingsScopeSearch } from "./settingsScope";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const AT = "2026-01-01T00:00:00.000Z";
const memoryOn = { projectMemoryEnabled: true };
const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);

const server = (
  label: string,
  settings: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = { projectMemory: true },
) =>
  decodeServerConfig({
    environment: {
      environmentId: label.toLowerCase(),
      label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities,
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: AT,
        models: [
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
          { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null },
        ],
      },
    ],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.4" },
      ...settings,
    },
  });

const built = (updated: number, skipped: number, failed: number): ProjectBuildMemoryResult => ({
  projects: [
    {
      projectId: ProjectId.make("built"),
      projectTitle: "built",
      processedThreads: updated + skipped + failed,
      updatedEntries: updated,
      skippedThreads: skipped,
      failedThreads: failed,
    },
  ],
  totalProcessedThreads: updated + skipped + failed,
  totalUpdatedEntries: updated,
  totalSkippedThreads: skipped,
  totalFailedThreads: failed,
});

/**
 * Connects to `servers`, each with a checkout of the same repository. Only what a connection
 * reports and the two requests are replaced; the atoms and hooks above them are the app's own.
 */
async function openMemorySettings(
  servers: readonly ServerConfig[],
  {
    search = {},
    scopes = AuthStandardClientScopes,
    saveGate,
  }: {
    search?: SettingsScopeSearch;
    scopes?: readonly AuthEnvironmentScope[];
    saveGate?: Promise<void>;
  } = {},
) {
  // A value read before the atoms below are replaced would stay cached.
  appAtomRegistry.reset();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => appAtomRegistry.reset());
  const report = <A,>(atom: Atom.Atom<A>, read: (get: Atom.AtomContext) => A) =>
    stack.use(vi.spyOn(atom, "read").mockImplementation(read));

  const configs = Atom.make(
    new Map(servers.map((config) => [config.environment.environmentId, config])),
  ).pipe(Atom.keepAlive);
  report(environmentCatalog.catalogValueAtom, () => ({
    isReady: true,
    entries: new Map(
      servers.map(({ environment: { environmentId, label } }) => [
        environmentId,
        {
          target: new BearerConnectionTarget({ environmentId, label, connectionId: label }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  }));
  report(environmentProjects.projectsAtom, () =>
    servers.map(({ environment: { environmentId } }) => ({
      id: ProjectId.make(`${environmentId}-app`),
      environmentId,
      title: "app",
      workspaceRoot: `/workspace/${environmentId}/app`,
      repositoryIdentity: {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
      },
      defaultModelSelection: null,
      scripts: [],
      createdAt: AT,
      updatedAt: AT,
    })),
  );
  for (const { auth, environment } of servers) {
    const { environmentId } = environment;
    report(environmentCatalog.stateAtom(environmentId), () =>
      AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
    );
    report(environmentSession.sessionStateAtom(environmentId), () =>
      AsyncResult.success({ authenticated: true, auth, scopes }),
    );
    report(
      serverEnvironment.configValueAtom(environmentId),
      (get) => get(configs).get(environmentId) ?? null,
    );
  }

  const save = stack.use(
    vi
      .spyOn(serverEnvironment.updateSettings, "run")
      .mockImplementation((registry, { environmentId, input }) =>
        Effect.gen(function* () {
          if (saveGate) yield* Effect.promise(() => saveGate);
          const config = registry.get(configs).get(environmentId)!;
          const settings = applyServerSettingsPatch(config.settings, input.patch);
          registry.update(configs, (current) =>
            new Map(current).set(environmentId, { ...config, settings }),
          );
          return settings;
        }),
      ),
  );
  const build = stack.use(
    vi
      .spyOn(projectEnvironment.buildMemory, "run")
      .mockImplementation(() => Effect.succeed(built(2, 3, 0))),
  );
  const toast = stack.use(vi.spyOn(toastManager, "add"));
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <SettingsScopeProvider search={search} onChange={() => {}}>
          <ProjectMemorySettings />
        </SettingsScopeProvider>
      </AppAtomRegistryProvider>,
    ),
  );
  const owned = stack.move();
  return {
    ...screen,
    build,
    toast,
    savedPatches: () => save.mock.calls.map(([, { input }]) => input.patch),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const memoryModel = (screen: Screen) => screen.getByRole("button", { name: /^Memory model/ });
const buildButton = (screen: Screen) =>
  screen.getByRole("button", { name: "Build historical session memory" });

it.each([
  { scope: "an environment", search: {}, patch: memoryOn },
  {
    scope: "a project",
    search: { project: "github.com/acme/app" },
    patch: { projectSettingsOverrides: { "desk-app": memoryOn } },
  },
])(
  "waits for memory to be enabled on $scope before allowing a build",
  async ({ search, patch }) => {
    const save = Promise.withResolvers<void>();
    await using screen = await openMemorySettings([server("Desk")], {
      search,
      saveGate: save.promise,
    });
    const toggle = screen.getByRole("switch", { name: "Cross-session project memory" });
    await expect.element(toggle).not.toBeChecked();
    await expect.element(memoryModel(screen)).not.toBeInTheDocument();
    await expect.element(buildButton(screen)).not.toBeInTheDocument();

    await userEvent.click(toggle);

    await expect.element(toggle).toBeChecked();
    await expect.element(memoryModel(screen)).toBeEnabled();
    await expect.element(buildButton(screen)).toBeDisabled();
    await expect.element(screen.getByText("Saving…")).toBeVisible();

    save.resolve();
    await expect.element(buildButton(screen)).toBeEnabled();
    expect(screen.savedPatches()).toEqual([patch]);
  },
);

it("saves a chosen memory model and follows text generation again after a reset", async () => {
  const save = Promise.withResolvers<void>();
  await using screen = await openMemorySettings([server("Studio", memoryOn)], {
    saveGate: save.promise,
  });
  const reset = screen.getByRole("button", { name: "Reset memory model to default" });
  await expect.element(memoryModel(screen)).toHaveTextContent("GPT-5.4");
  await expect.element(reset).not.toBeInTheDocument();

  await userEvent.click(memoryModel(screen));
  await userEvent.click(page.getByRole("option", { name: /GPT-5\.5/ }));
  await expect.element(memoryModel(screen)).toHaveTextContent("GPT-5.5");
  await expect.element(buildButton(screen)).toBeDisabled();

  save.resolve();
  await expect.element(buildButton(screen)).toBeEnabled();

  await userEvent.click(reset);
  await expect.element(memoryModel(screen)).toHaveTextContent("GPT-5.4");
  await expect.element(reset).not.toBeInTheDocument();
  await expect.element(buildButton(screen)).toBeEnabled();
  expect(screen.savedPatches()).toEqual([
    { projectMemoryModelSelection: { instanceId: "codex", model: "gpt-5.5" } },
    { projectMemoryModelSelection: null },
  ]);
});

it("shows Mixed without a reset when environments inherit different memory models", async () => {
  await using screen = await openMemorySettings([
    server("Desk", memoryOn),
    server("Laptop", {
      ...memoryOn,
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.5" },
    }),
  ]);

  await expect.element(memoryModel(screen)).toHaveTextContent("Mixed");
  await expect
    .element(screen.getByRole("button", { name: "Reset memory model to default" }))
    .not.toBeInTheDocument();
});

// Laptop has memory off. Server has it on for one project only.
it.each([
  {
    scope: "all environments",
    search: {},
    requests: [
      { environmentId: "desk", input: {} },
      { environmentId: "server", input: {} },
    ],
    summary: "Updated 4 entries, skipped 6 across 2 projects.",
  },
  {
    scope: "one environment",
    search: { machine: "desk" },
    requests: [{ environmentId: "desk", input: {} }],
    summary: "Updated 2 entries, skipped 3 across 1 project.",
  },
  {
    scope: "an environment with memory enabled only by a project override",
    search: { machine: "server" },
    requests: [{ environmentId: "server", input: {} }],
    summary: "Updated 2 entries, skipped 3 across 1 project.",
  },
  {
    scope: "a project",
    search: { project: "github.com/acme/app" },
    requests: [
      { environmentId: "desk", input: { projectId: "desk-app" } },
      { environmentId: "server", input: { projectId: "server-app" } },
    ],
    summary: "Updated 4 entries, skipped 6 across 2 projects.",
  },
])("builds what has memory on in $scope", async ({ search, requests, summary }) => {
  await using screen = await openMemorySettings(
    [
      server("Desk", memoryOn),
      server("Laptop"),
      server("Server", { projectSettingsOverrides: { "server-app": memoryOn } }),
    ],
    { search },
  );

  if (search.machine === "server") {
    await expect.element(memoryModel(screen)).not.toBeInTheDocument();
  }
  await userEvent.click(buildButton(screen));

  await expect.element(screen.getByText(summary)).toBeVisible();
  expect(screen.build.mock.calls.map(([, request]) => request)).toEqual(requests);
  expect(screen.toast).toHaveBeenCalledExactlyOnceWith({
    type: "success",
    title: "Session memory built",
    description: summary,
  });
});

it("reports each failure and the counts of the rest once every build ends", async () => {
  await using screen = await openMemorySettings([
    server("Desk", memoryOn),
    server("Laptop", memoryOn),
  ]);
  const laptop = Promise.withResolvers<ProjectBuildMemoryResult>();
  screen.build.mockImplementation((_registry, { environmentId }) =>
    environmentId === "desk"
      ? Effect.fail(new ProjectMemoryError({ reason: "busy" }))
      : Effect.promise(() => laptop.promise),
  );

  await userEvent.click(buildButton(screen));
  await vi.waitFor(() =>
    expect(screen.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not build session memory on Desk",
      description: "Memory build is already in progress for projects.",
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Building…" })).toBeDisabled();

  laptop.resolve(built(1, 0, 4));
  const summary = "Updated 1 entry, skipped 0, 4 failed across 1 project.";
  await expect.element(screen.getByText(summary)).toBeVisible();
  expect(screen.toast).toHaveBeenLastCalledWith({
    type: "warning",
    title: "Session memory partly built",
    description: summary,
  });

  screen.build.mockImplementation(() => Effect.succeed(built(0, 5, 0)));
  await userEvent.click(buildButton(screen));
  await expect
    .element(screen.getByText("All historical threads are already up to date."))
    .toBeVisible();
  await expect.element(screen.getByText(summary)).not.toBeInTheDocument();
});

it.each([
  {
    missing: "server support",
    capabilities: {},
    scopes: AuthStandardClientScopes,
    reason: "Update the server to build historical session memory.",
  },
  {
    missing: "permission",
    capabilities: { projectMemory: true },
    scopes: AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
    reason: "This connection lacks permission to build session memory.",
  },
])("keeps the build off without $missing", async ({ capabilities, scopes, reason }) => {
  await using screen = await openMemorySettings([server("Desk", memoryOn, capabilities)], {
    scopes,
  });
  await expect.element(buildButton(screen)).toBeDisabled();
  await expect.element(screen.getByText(reason)).toBeVisible();
});
