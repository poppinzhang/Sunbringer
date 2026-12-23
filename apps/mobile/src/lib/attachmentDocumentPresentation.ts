import type { FilePreviewKind } from "@t3tools/shared/filePreview";

export function attachmentDocumentPresentation(input: {
  kind: FilePreviewKind;
  hasTable: boolean;
  hasModelSource: boolean;
  hasEnvironment: boolean;
  rendered: boolean;
}) {
  const renderedMode = input.hasTable
    ? "table"
    : input.kind === "markdown" && input.hasEnvironment
      ? "markdown"
      : input.kind === "html"
        ? "html"
        : input.kind === "model" && input.hasModelSource
          ? "model"
          : null;
  return {
    renderedMode,
    activeMode: input.rendered && renderedMode !== null ? renderedMode : "source",
  } as const;
}
