import { expect, it } from "vite-plus/test";

import { compactMenuBranchLabel } from "./ThreadGitControls.logic";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/😀-long-branch-name-😀-a-menu")).toBe("feature/…-a-menu");
});

it.each([
  [
    "ZWJ sequence at the head cut",
    "a".repeat(7) + "\u{1f469}\u200d\u{1f4bb}" + "z".repeat(17),
    "aaaaaaa…zzzzzzzz",
  ],
  ["skin tone at the tail cut", "a".repeat(20) + "👍🏽" + "z".repeat(6), "aaaaaaaaa…zzzzzz"],
])("omits a split emoji: %s", (_description, branch, expected) => {
  expect(compactMenuBranchLabel(branch)).toBe(expected);
});

it("keeps flag emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feat/ab🇺🇸-12345678901234567890")).toBe("feat/ab…34567890");
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸123456")).toBe("feature/1…123456");
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸\u{1D165}1234")).toBe(
    "feature/1…1234",
  );
});

it("keeps combining marks with their letter at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("t3/परीक्षणशाखाबदलावनयापेजसंपादकमनक")).toBe("t3/परीक्ष…पादकमनक");
  expect(compactMenuBranchLabel("t3/abcdee\u0301-ijklmnopqrstuvwxyz")).toBe("t3/abcde…stuvwxyz");
  expect(compactMenuBranchLabel("t3/abcdea\u0302\u0309\u0301stuvwxy")).toBe("t3/abcde…stuvwxy");
});
