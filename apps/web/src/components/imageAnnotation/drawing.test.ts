import { describe, expect, it } from "vite-plus/test";

import { clientPointToImagePoint } from "./drawing";

describe("annotation coordinates", () => {
  it("keeps fractional source pixels across CSS scaling and clamps captured drags at image edges", () => {
    const bounds = { left: 17.25, top: 10.5, width: 600, height: 450 };
    const image = { width: 1500, height: 1125 };
    expect(clientPointToImagePoint({ x: 30.75, y: 104 }, bounds, image)).toEqual({
      x: 33.75,
      y: 233.75,
    });
    expect(clientPointToImagePoint({ x: -5, y: 500 }, bounds, image)).toEqual({
      x: 0,
      y: 1125,
    });
  });
});
