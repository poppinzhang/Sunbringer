import { describe, expect, it, vi } from "vite-plus/test";

import { showMoreOlderSettled } from "./olderSettledShelf";

vi.mock("./threads", () => ({}));
vi.mock("./atom-registry", () => ({ appAtomRegistry: undefined }));

describe("showMoreOlderSettled", () => {
  it("retries a failed page without revealing another one", () => {
    let visibleCount = 10;
    let retries = 0;
    const showMore = () => {
      visibleCount += 25;
    };
    const retry = () => {
      retries += 1;
    };

    showMoreOlderSettled({ retry }, false, showMore);
    expect(visibleCount).toBe(35);

    showMoreOlderSettled({ retry }, true, showMore);
    expect(visibleCount).toBe(35);
    expect(retries).toBe(2);
  });
});
