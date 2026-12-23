import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { stashEntrySnippet } from "./ComposerStashMenu";

const snippet = (...args: Parameters<typeof stashEntrySnippet>) => stashEntrySnippet(...args).text;

const entry = (prompt: string) => ({
  id: "stash-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  prompt,
  attachments: [],
  droppedImageNames: [],
});

describe("stashEntrySnippet", () => {
  it("cuts a long prompt on a whole character with no space before the ellipsis", () => {
    expect(snippet(entry(`${"a".repeat(89)}😀 and more`))).toBe(`${"a".repeat(89)}…`);
    expect(snippet(entry(`${"a".repeat(88)}😀 and more`))).toBe(`${"a".repeat(88)}😀…`);
    expect(snippet(entry(`${"a".repeat(89)} word`))).toBe(`${"a".repeat(89)}…`);
  });

  it("does not cut a combining mark off its letter", () => {
    expect(snippet(entry(`${"a".repeat(89)}कि and more`))).toBe(`${"a".repeat(89)}…`);
    expect(snippet(entry(`${"a".repeat(89)}e\u0301 and more`))).toBe(`${"a".repeat(89)}…`);
  });

  it.each([87, 88])("keeps a Brahmi vowel sign with its letter after %i characters", (length) => {
    const prefix = "a".repeat(length);
    expect(snippet(entry(`${prefix}\u{11013}\u{11038} and more`))).toBe(`${prefix}…`);
  });

  it("shows context chips by their label", () => {
    const file = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("readme"),
      label: "README.md",
    });
    expect(snippet(entry(`Summarize ${file} please`))).toBe("Summarize README.md please");
  });

  it("counts unreadable and still-saving images in an image-only prompt", () => {
    expect(snippet({ ...entry(""), unreadableImageNames: ["shot.png"] })).toBe("(1 image)");
    expect(
      snippet({
        ...entry(""),
        droppedImageNames: ["big.png"],
        unreadableImageNames: ["shot.png"],
      }),
    ).toBe("(2 images)");
    expect(snippet({ ...entry(""), pendingImageCount: 1 })).toBe("(1 image)");
  });
});
