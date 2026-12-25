import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import * as environments from "~/state/environments";
import * as queries from "~/state/queries";
import { environmentThreadShells } from "~/state/threads";
import { act, render } from "../../test/render";
import { ThreadLinkPicker } from "./ThreadLinkPicker";

vi.mock(import("~/state/environments"), { spy: true });
vi.mock(import("~/state/queries"), { spy: true });

const here = EnvironmentId.make("laptop");
const remote = EnvironmentId.make("remote");

function remoteThread(name: string, title: string) {
  const id = ThreadId.make(name);
  return {
    environmentId: remote,
    id,
    projectId: ProjectId.make("application"),
    title,
    archivedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  } as EnvironmentThreadShell;
}

function setupPicker(initialThreads: readonly EnvironmentThreadShell[] = []) {
  const registry = AtomRegistry.make();
  const threads = registry.ensureNode(environmentThreadShells.visibleThreadShellsAtom);
  threads.setInitialValue(initialThreads);
  registry.mount(environmentThreadShells.visibleThreadShellsAtom);
  return {
    view: () => (
      <RegistryContext value={registry}>
        <ThreadLinkPicker
          environmentId={here}
          pending={false}
          isLinked={() => false}
          onSelect={vi.fn()}
        />
      </RegistryContext>
    ),
    setThreads: (next: readonly EnvironmentThreadShell[]) =>
      act(() => threads.setInitialValue(next)),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("waits for the local search before explaining that a match is elsewhere", async () => {
  using picker = setupPicker([remoteThread("deploy", "Deploy fix")]);
  using _environments = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([here, remote]);
  let localSearch: "pending" | "failed" | "settled" = "pending";
  using _search = vi.spyOn(queries, "useThreadSearch").mockImplementation((ids, query) => ({
    matches: [],
    query,
    isPending: ids.includes(here) && query !== "" && localSearch === "pending",
    isSettled: true,
    failed: ids.length === 1 && ids[0] === here && query !== "" && localSearch === "failed",
  }));
  await using screen = await render(picker.view());
  await screen.getByPlaceholder("Search threads or projects...").fill("deploy");
  await expect.element(screen.getByText("Searching…")).toBeVisible();

  localSearch = "failed";
  await screen.rerender(picker.view());
  await expect.element(screen.getByText("Search failed")).toBeVisible();

  localSearch = "settled";
  await screen.rerender(picker.view());
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();
});

it("keeps searching while another environment may still hold a match", async () => {
  using picker = setupPicker();
  using _environments = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([here, remote]);
  let remotePending = true;
  let localFailed = false;
  using _search = vi.spyOn(queries, "useThreadSearch").mockImplementation((ids, query) => ({
    matches: [],
    query,
    isPending: ids.includes(remote) && query !== "" && remotePending,
    isSettled: true,
    failed: ids.includes(here) && query !== "" && localFailed,
  }));
  await using screen = await render(picker.view());
  await screen.getByPlaceholder("Search threads or projects...").fill("older notes");
  await expect.element(screen.getByRole("status")).toHaveTextContent("Searching…");

  localFailed = true;
  await screen.rerender(picker.view());
  await expect.element(screen.getByRole("status")).toHaveTextContent("Search failed");

  localFailed = false;
  await picker.setThreads([remoteThread("older", "Older notes")]);
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();

  remotePending = false;
  await picker.setThreads([]);
  await expect.element(screen.getByRole("status")).toHaveTextContent("No active threads found.");
});
