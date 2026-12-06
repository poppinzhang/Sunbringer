import { describe, expect, it } from "vite-plus/test";

import { formatCompactDiffCount } from "./DiffStatLabel";

describe("formatCompactDiffCount", () => {
  it("promotes counts when rounding reaches the next suffix", () => {
    const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
    expect(formatCompactDiffCount(999_499, decimal)).toBe("999k");
    expect(formatCompactDiffCount(999_500, decimal)).toBe("1m");
    expect(formatCompactDiffCount(999_499_999, decimal)).toBe("999m");
    expect(formatCompactDiffCount(999_500_000, decimal)).toBe("1b");
  });
  it("rounds half steps up with the active locale's decimal separator", () => {
    const decimal = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
    expect(formatCompactDiffCount(1_050, decimal)).toBe("1,1k");
    expect(formatCompactDiffCount(1_050_000, decimal)).toBe("1,1m");
  });
});
