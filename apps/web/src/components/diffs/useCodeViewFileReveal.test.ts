import type { CodeViewScrollTarget, SelectionSide } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewFileReveal } from "./useCodeViewFileReveal";

function viewer(initialItems: ReadonlyArray<string>) {
  const items = new Set(initialItems);
  const scrolls: CodeViewScrollTarget[] = [];
  const collapsed = new Set<string>();
  return {
    items,
    collapsed,
    scrolls,
    getInstance: () => ({}),
    getItem: (id: string) => (items.has(id) ? { collapsed: collapsed.has(id) } : undefined),
    scrollTo: (target: CodeViewScrollTarget) => scrolls.push(target),
  };
}

describe("createCodeViewFileReveal", () => {
  it("scrolls at once to a file the viewer holds", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer(["a"]);
    reveal.attach(view);

    reveal.request("a");

    expect(view.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    const range = { start: 12, side: "deletions", end: 15, endSide: "additions" } as const;
    view.collapsed.add("a");
    reveal.request("a", range);
    expect(view.scrolls).toHaveLength(1);
    view.collapsed.delete("a");
    reveal.flush();
    expect(view.scrolls.at(-1)).toEqual({ type: "range", id: "a", range, align: "center" });
  });

  it("keeps a missing file pending until a flush finds it, then drops it", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer([]);
    reveal.attach(view);

    reveal.request("a");
    reveal.flush();
    expect(view.scrolls).toEqual([]);

    view.items.add("a");
    reveal.flush();
    reveal.flush();
    expect(view.scrolls).toHaveLength(1);
  });

  it("applies a reveal asked before the viewer mounted once it holds the file", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer([]);
    let positioned = 0;

    reveal.request("a", undefined, () => {
      positioned += 1;
    });
    reveal.attach(view);
    expect(view.scrolls).toEqual([]);
    expect(positioned).toBe(0);

    view.items.add("a");
    view.collapsed.add("a");
    reveal.flush();
    expect(view.scrolls).toEqual([]);
    expect(positioned).toBe(0);

    view.collapsed.delete("a");
    reveal.flush();
    expect(view.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    expect(positioned).toBe(1);
  });

  it("drops a pending reveal when the diff changes to one with the same file", () => {
    const reveal = createCodeViewFileReveal();
    const next = viewer(["a"]);

    reveal.setScope("turn-1");
    reveal.request("a");
    reveal.setScope("turn-2");
    reveal.attach(next);
    reveal.flush();

    expect(next.scrolls).toEqual([]);
  });

  it("renders the destination file and expands context before positioning its range", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer(["a"]);
    let rendered = false;
    let expanded = false;
    const instance = {
      revealLine: () => {
        if (expanded) return false;
        expanded = true;
        return true;
      },
      getLinePosition: () => (expanded ? { top: 100, height: 20 } : undefined),
    };
    reveal.attach({
      ...view,
      getInstance: () => ({ getRenderedItems: () => (rendered ? [{ id: "a", instance }] : []) }),
    });
    const range = { start: 12, end: 15, side: "additions" } as const;
    reveal.request("a", range);
    expect(view.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    rendered = true;
    reveal.flush();
    expect(expanded).toBe(true);
    expect(view.scrolls).toHaveLength(1);
    reveal.flush();
    expect(view.scrolls.at(-1)).toEqual({ type: "range", id: "a", range, align: "center" });
  });

  it("expands a patch-only file to an unchanged line before positioning it", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer(["a"]);
    let partial = true;
    const expanded: unknown[] = [];
    const instance = {
      getDiffForSearch: () =>
        ({
          isPartial: partial,
          hunks: [{ additionStart: 10, additionCount: 5, deletionStart: 10, deletionCount: 5 }],
        }) as never,
      expandHunk: (...args: unknown[]) => expanded.push(args),
      revealLine: () => false,
      getLinePosition: () => ({ top: 100, height: 20 }),
    };
    reveal.attach({
      ...view,
      getInstance: () => ({ getRenderedItems: () => [{ id: "a", instance }] }),
    });
    const range = { start: 30, end: 30, side: "additions" } as const;
    reveal.request("a", range);
    expect(expanded).toEqual([[1, "up", 26]]);
    reveal.flush();
    expect(view.scrolls).toEqual([]);
    // The expander loads the file; the next render holds the line.
    partial = false;
    reveal.flush();
    expect(view.scrolls).toEqual([{ type: "range", id: "a", range, align: "center" }]);

    // Removed lines always sit in a hunk, and a deleted file has no contents to load.
    const deleted = viewer(["d"]);
    const removedRange = { start: 3, end: 4, side: "deletions" } as const;
    reveal.attach({
      ...deleted,
      getInstance: () => ({
        getRenderedItems: () => [
          {
            id: "d",
            instance: {
              ...instance,
              getDiffForSearch: () =>
                ({
                  isPartial: true,
                  hunks: [
                    { additionStart: 0, additionCount: 0, deletionStart: 1, deletionCount: 8 },
                  ],
                }) as never,
            },
          },
        ],
      }),
    });
    reveal.request("d", removedRange);
    expect(expanded).toHaveLength(1);
    expect(deleted.scrolls).toEqual([
      { type: "range", id: "d", range: removedRange, align: "center" },
    ]);
  });

  it("positions a removed line without expanding the unchanged lines below its hunk", () => {
    const reveal = createCodeViewFileReveal();
    const view = viewer(["a"]);
    const expanded: number[] = [];
    const hunk = { additionStart: 10, additionCount: 2, deletionStart: 10, deletionCount: 6 };
    const instance = {
      getDiffForSearch: () => ({ isPartial: false, hunks: [hunk] }) as never,
      // Like the viewer, a line outside the hunk on its side expands the collapsed gap.
      revealLine: (line: number, side: SelectionSide = "additions") => {
        const [start, count] =
          side === "deletions"
            ? [hunk.deletionStart, hunk.deletionCount]
            : [hunk.additionStart, hunk.additionCount];
        if ((line >= start && line < start + count) || expanded.includes(line)) return false;
        expanded.push(line);
        return true;
      },
      getLinePosition: () => ({ top: 100, height: 20 }),
    };
    reveal.attach({
      ...view,
      getInstance: () => ({ getRenderedItems: () => [{ id: "a", instance }] }),
    });

    const removed = { start: 14, end: 15, side: "deletions" } as const;
    reveal.request("a", removed);
    expect(expanded).toEqual([]);
    expect(view.scrolls).toEqual([{ type: "range", id: "a", range: removed, align: "center" }]);

    const mixed = { start: 15, side: "deletions", end: 30, endSide: "additions" } as const;
    reveal.request("a", mixed);
    expect(expanded).toEqual([30]);
    reveal.flush();
    expect(view.scrolls.at(-1)).toEqual({ type: "range", id: "a", range: mixed, align: "center" });
  });

  it("drops a pending reveal when another diff's viewer replaces it, but repositions a range a remount loses", () => {
    const draws: Array<() => void> = [];
    const draw = () => {
      for (const run of draws.splice(0)) run();
    };
    const reveal = createCodeViewFileReveal(undefined, (run) => draws.push(run));
    const first = viewer([]);
    // Item ids carry the diff's scope, so another diff's viewer holds other ids.
    const second = viewer(["b"]);
    reveal.attach(first);

    reveal.request("a");
    draw();
    reveal.attach(null);
    reveal.attach(second);
    second.items.add("a");
    reveal.flush();
    draw();
    expect(second.scrolls).toEqual([]);

    reveal.request("a");
    draw();
    expect(second.scrolls).toHaveLength(1);

    // The first diff load remounts the viewer right after a range scroll, so it is repeated there.
    const range = { start: 3, end: 4, side: "additions" } as const;
    const remounted = viewer(["a"]);
    reveal.request("a", range);
    draw();
    expect(second.scrolls).toHaveLength(2);
    reveal.attach(null);
    reveal.attach(remounted);
    draw();
    expect(remounted.scrolls).toEqual([{ type: "range", id: "a", range, align: "center" }]);
    // That scroll left the view where it was, so the reveal is over.
    draw();
    reveal.flush();
    draw();
    expect(remounted.scrolls).toHaveLength(1);

    // A remounted viewer starts at the top, so an off-screen file must be scrolled into view again.
    const virtualized = () => {
      const view = viewer(["a"]);
      let rendered = false;
      const file = { getLinePosition: () => ({ top: 100, height: 20 }) };
      const instance = { getRenderedItems: () => (rendered ? [{ id: "a", instance: file }] : []) };
      return {
        ...view,
        show: () => {
          rendered = true;
        },
        getInstance: () => instance,
      };
    };
    const beforeRemount = virtualized();
    const afterRemount = virtualized();
    reveal.attach(beforeRemount);
    reveal.request("a", range);
    draw();
    beforeRemount.show();
    reveal.flush();
    draw();
    reveal.attach(null);
    reveal.attach(afterRemount);
    draw();
    expect(afterRemount.scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
    afterRemount.show();
    reveal.flush();
    draw();
    expect(afterRemount.scrolls).toEqual([
      { type: "item", id: "a", align: "start" },
      { type: "range", id: "a", range, align: "center" },
    ]);

    // Scrolling away before that second pass keeps the user where they went.
    const scrolledAway = viewer(["a"]);
    reveal.request("a", range);
    draw();
    reveal.cancel();
    reveal.attach(null);
    reveal.attach(scrolledAway);
    reveal.flush();
    draw();
    expect(scrolledAway.scrolls).toEqual([]);
  });
});
