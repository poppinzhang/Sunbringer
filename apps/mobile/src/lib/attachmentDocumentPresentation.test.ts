import { expect, it } from "vite-plus/test";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { attachmentDocumentPresentation } from "./attachmentDocumentPresentation";

it.each([
  [
    "report.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "unsupported",
  ],
  [
    "budget.xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "unsupported",
  ],
  [
    "deck.pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "unsupported",
  ],
  ["report.docx", "text/plain", "text"],
  ["report.docx", "application/octet-stream", "unsupported"],
  ["analysis.ipynb", "application/x-ipynb+json", "text"],
  ["chart.mmd", "text/vnd.mermaid", "text"],
  ["chart.mermaid", "text/plain", "text"],
  ["chart.mmd", "application/octet-stream", "text"],
  ["font.ttf", "font/ttf", "unsupported"],
  ["scene.glb", "model/gltf-binary", "unsupported"],
  ["scene.glb", "application/octet-stream", "unsupported"],
  ["scene.blend", "application/x-blender", "unsupported"],
  ["scene.blend", "application/octet-stream", "unsupported"],
  ["scene.fbx", "application/octet-stream", "text"],
] as const)("preserves mobile's existing path for %s (%s)", (name, mimeType, expected) => {
  expect(filePreviewKind({ name, mimeType }, { richDocuments: false })).toBe(expected);
});

it("classifies .glb and .blend models as non-toggleable rich documents", () => {
  expect(filePreviewKind({ name: "scene.glb", mimeType: "model/gltf-binary" })).toBe("model");
  expect(filePreviewKind({ name: "scene.blend", mimeType: "application/x-blender" })).toBe("model");
  expect(filePreviewKind({ name: "scene.blend", mimeType: "application/octet-stream" })).toBe(
    "model",
  );
  expect(
    attachmentDocumentPresentation({
      kind: "model",
      hasTable: false,
      hasModelSource: false,
      hasEnvironment: true,
      rendered: true,
    }),
  ).toEqual({
    renderedMode: null,
    activeMode: "source",
  });
});

it.each([
  [true, "model"],
  [false, "source"],
] as const)(
  "switches an ASCII .fbx model between 3D and source (rendered: %s)",
  (rendered, activeMode) => {
    expect(
      attachmentDocumentPresentation({
        kind: "model",
        hasTable: false,
        hasModelSource: true,
        hasEnvironment: true,
        rendered,
      }),
    ).toEqual({ renderedMode: "model", activeMode });
  },
);
