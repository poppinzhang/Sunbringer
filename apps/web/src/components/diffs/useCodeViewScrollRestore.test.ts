import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

type Row = { lineNumber: number; top: number };

const file = (rows: Row[]) => ({
  getNumericScrollAnchor: (top: number) => rows.find((row) => row.top >= top),
});

function viewer(scrollHeight: number, height = 500, rows: Row[] = []) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () => [{ id: "notes.txt", instance: file(rows) }],
    getTopForItem: (id: string): number | undefined => (id === "notes.txt" ? 120 : undefined),
  };
  // Where Pierre lands each request: an item target at its top less the offset, clamped.
  const scrolls: number[] = [];
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    scrolls,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
      if (target.type !== "item") return;
      const top = 120 - (target.offset ?? 0);
      scrolls.push(Math.max(0, Math.min(top, instance.scrollHeight - instance.height)));
    },
  };
}

function mount(
  scopeKey: string,
  view: Parameters<ReturnType<typeof createCodeViewScrollRestore>["attach"]>[0],
  settled = true,
  loadMore: (() => void) | null = null,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore);
  restore.attach(view);
  return restore;
}

describe("createCodeViewScrollRestore", () => {
  // 9500 is the very end and 9469 sits within the last sticky header's height of it.
  it.each([4000, 9469, 9500])(
    "puts a remounted viewer back at its scope's position %i, not another scope's",
    (scrollTop) => {
      const first = viewer(10_000);
      mount(`thread-a-${scrollTop}`, first).onScroll(scrollTop, first.instance);
      const other = viewer(10_000);
      mount(`thread-b-${scrollTop}`, other).onScroll(1200, other.instance);

      const again = viewer(10_000);
      mount(`thread-a-${scrollTop}`, again);
      expect(again.scrolls).toEqual([scrollTop]);
    },
  );

  it("loads more files until the position is reachable, then gives up once none remain", () => {
    const first = viewer(10_000);
    mount("thread-c", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-c", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(loading.scrolls).toEqual([]);
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.flush();
    restore.flush();
    expect(loading.scrolls).toEqual([4000]);

    const shrunk = viewer(2000);
    const settling = mount("thread-c", shrunk, false);
    settling.flush();
    expect(shrunk.scrolls).toEqual([]);
    settling.update("thread-c", true, null);
    settling.flush();
    expect(shrunk.scrolls).toEqual([1500]);
  });

  it("keeps loading but stays where the user scrolls while the saved position is pending", () => {
    const first = viewer(10_000);
    mount("thread-e", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-e", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.onScroll(150, loading.instance);
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.update("thread-e", true, null);
    restore.flush();
    expect(loading.scrolls).toEqual([]);

    const again = viewer(10_000);
    mount("thread-e", again);
    expect(again.scrolls).toEqual([]);
  });

  it("forgets a position that a reveal or collapsing every file replaced", () => {
    const first = viewer(10_000);
    const restore = mount("thread-d", first);
    restore.onScroll(4000, first.instance);
    restore.discard();

    const again = viewer(10_000);
    mount("thread-d", again);
    expect(again.scrolls).toEqual([]);
  });

  // Rows not drawn since the remount, such as review threads, have estimated heights.
  it("puts a remounted viewer back at the line it left, not the same offset", () => {
    const first = viewer(10_000, 500, [
      { lineNumber: 17, top: 540 },
      { lineNumber: 18, top: 560 },
    ]);
    const left = mount("line-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    // A closed sheet's scroller is hidden or out of the document and reads 0.
    first.instance.scrollTop = 0;
    first.instance.height = 0;
    left.attach(null);

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      {
        type: "line",
        id: "notes.txt",
        lineNumber: 18,
        side: "additions",
        offset: 4,
        align: "start",
      },
    ]);
  });

  it("anchors to the first line of a file whose header is just below the top", () => {
    const first = viewer(10_000);
    first.instance.getRenderedItems = () => [
      { id: "above.txt", instance: file([{ lineNumber: 40, top: 580 }]) },
      { id: "notes.txt", instance: file([{ lineNumber: 42, top: 56 }]) },
    ];
    first.instance.getTopForItem = (id) => (id === "above.txt" ? 0 : 664);
    const left = mount("below-header", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.attach(null);

    const again = viewer(10_500);
    mount("below-header", again);
    expect(again.targets).toEqual([
      {
        type: "line",
        id: "notes.txt",
        lineNumber: 42,
        side: "additions",
        offset: 44,
        align: "start",
      },
    ]);
  });
});
