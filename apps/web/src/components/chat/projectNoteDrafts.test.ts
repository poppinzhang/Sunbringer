import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSaveNoteResult } from "@t3tools/contracts/project";
import { expect, it, vi } from "vite-plus/test";

import { createProjectNoteDrafts } from "./projectNoteDrafts";
import type { readProjectNote, saveProjectNote } from "./projectNoteTransport";

const project = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("same-id"),
};
const remoteProject = { ...project, environmentId: EnvironmentId.make("remote") };
const otherProject = { ...project, projectId: ProjectId.make("other-id") };
const original = { revision: 2, content: "original" };

it.each([false, true])(
  "recovers edits across a reload, external edit: %s",
  async (editedElsewhere) => {
    using h = setup();
    const rows = new Map<string, string>();
    const storage = {
      getItem: (key: string) => rows.get(key) ?? null,
      setItem: (key: string, value: string) => {
        rows.set(key, value);
      },
      removeItem: (key: string) => {
        rows.delete(key);
      },
    };
    const firstPage = Object.assign(new EventTarget(), { sessionStorage: storage });
    const first = createProjectNoteDrafts(h.read, h.save, firstPage)(project);
    first.subscribe(() => {});
    await vi.runAllTimersAsync();
    first.change("just typed");
    firstPage.dispatchEvent(new Event("pagehide"));
    vi.clearAllTimers();
    expect(h.save).not.toHaveBeenCalled();
    if (editedElsewhere) h.read.mockResolvedValueOnce({ revision: 3, content: "other edit" });
    const secondPage = Object.assign(new EventTarget(), { sessionStorage: storage });
    const recovered = createProjectNoteDrafts(h.read, h.save, secondPage)(project);
    const close = recovered.subscribe(() => {});
    await vi.runAllTimersAsync();
    expect(recovered.getSnapshot()).toMatchObject({
      content: "just typed",
      phase: editedElsewhere ? "conflict" : "ready",
    });
    expect(h.save).toHaveBeenCalledTimes(editedElsewhere ? 0 : 1);
    close();
  },
);

function setup() {
  vi.useFakeTimers();
  const read = vi.fn<typeof readProjectNote>().mockResolvedValue(original);
  const save = vi.fn<typeof saveProjectNote>(async (_env, _project, content, revision) => ({
    status: "saved",
    note: { content, revision: revision + 1 },
  }));
  const forProject = createProjectNoteDrafts(read, save);
  return {
    read,
    save,
    forProject,
    draft: forProject(project),
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

it.each([remoteProject, otherProject])(
  "flushes edits to the project being left and serializes newer edits after switching to %o",
  async (target) => {
    using h = setup();
    const saved = Promise.withResolvers<ProjectSaveNoteResult>();
    h.save.mockReturnValueOnce(saved.promise);
    const leave = h.draft.subscribe(() => {});
    await vi.runAllTimersAsync();
    h.draft.change("one");
    h.draft.change("two");
    expect(h.save).not.toHaveBeenCalled();
    leave();
    expect(h.save.mock.calls).toEqual([[project.environmentId, project.projectId, "two", 2]]);

    const other = h.forProject(target);
    const closeOther = other.subscribe(() => {});
    const rejoined = h.forProject(project);
    const leaveAgain = rejoined.subscribe(() => {});
    await vi.runAllTimersAsync();
    expect(other.getSnapshot().content).toBe("original");
    expect(rejoined.getSnapshot().content).toBe("two");
    rejoined.change("");
    leaveAgain();
    closeOther();
    saved.resolve({ status: "saved", note: { revision: 3, content: "two" } });
    await vi.runAllTimersAsync();
    expect(h.save.mock.calls).toEqual([
      [project.environmentId, project.projectId, "two", 2],
      [project.environmentId, project.projectId, "", 3],
    ]);

    h.read.mockResolvedValueOnce({ revision: 5, content: "edited on another device" });
    const close = h.draft.subscribe(() => {});
    await vi.runAllTimersAsync();
    expect(h.draft.getSnapshot().content).toBe("edited on another device");
    close();
  },
);

it("recovers an unacknowledged save after reopening without conflicting with its own retry", async () => {
  using h = setup();
  h.read.mockRejectedValueOnce(new Error("offline"));
  let leave = h.draft.subscribe(() => {});
  await vi.runAllTimersAsync();
  expect(h.draft.getSnapshot().phase).toBe("loadFailed");
  h.draft.retry();
  await vi.runAllTimersAsync();
  h.save.mockRejectedValueOnce(new Error("connection lost"));
  h.draft.change("my draft");
  leave();
  await vi.runAllTimersAsync();

  leave = h.forProject(project).subscribe(() => {});
  expect(h.draft.getSnapshot()).toMatchObject({ content: "my draft", phase: "saveFailed" });
  h.save.mockResolvedValueOnce({ status: "conflict", note: { content: "my draft", revision: 3 } });
  h.draft.retry();
  await vi.runAllTimersAsync();
  expect(h.draft.getSnapshot()).toMatchObject({ phase: "ready", note: { revision: 3 } });
  leave();
});

it.each(["mine", "saved"])(
  "retains both sides of a conflict until the user chooses %s",
  async (choice) => {
    using h = setup();
    const reply = Promise.withResolvers<ProjectSaveNoteResult>();
    const other = { revision: 4, content: "another device's edit" };
    h.save.mockReturnValueOnce(reply.promise);
    const leave = h.draft.subscribe(() => {});
    await vi.runAllTimersAsync();
    h.draft.change("first edit");
    await vi.runAllTimersAsync();
    h.draft.change("newer local edit");
    leave();
    reply.resolve({ status: "conflict", note: other });
    await vi.runAllTimersAsync();
    const close = h.draft.subscribe(() => {});
    expect(h.draft.getSnapshot()).toMatchObject({
      phase: "conflict",
      content: "newer local edit",
      note: other,
    });
    h.draft.change("merged by hand");
    await vi.runAllTimersAsync();
    expect(h.save).toHaveBeenCalledTimes(1);
    if (choice === "mine") {
      h.draft.keepMyEdits();
      await vi.runAllTimersAsync();
      expect(h.save).toHaveBeenLastCalledWith(
        project.environmentId,
        project.projectId,
        "merged by hand",
        4,
      );
      expect(h.draft.getSnapshot()).toMatchObject({ phase: "ready", content: "merged by hand" });
    } else {
      h.draft.useSavedVersion();
      expect(h.draft.getSnapshot()).toMatchObject({ phase: "ready", content: other.content });
      expect(h.save).toHaveBeenCalledTimes(1);
    }
    close();
  },
);
