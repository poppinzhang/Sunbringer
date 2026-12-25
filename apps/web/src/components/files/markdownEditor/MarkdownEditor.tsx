import { useAtomValue } from "@effect/atom-react";
import { Selection } from "@milkdown/prose/state";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isHostPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { resolvePanelFilePath } from "~/components/chat/ChatMarkdownMedia";
import {
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
} from "~/components/chat/markdownFragments";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getRenderedAppearance } from "~/hooks/useTheme";
import { isRichTextFormattingShortcut } from "~/keybindings";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { useOpenIssueLink } from "~/lib/openIssueLink";
import { useOpenChangeRequestLink } from "~/lib/openPullRequestLink";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { normalizeMarkdownLinkHrefKey, resolveMarkdownFileLinkMeta } from "~/markdown-links";
import { useRightPanelStore } from "~/rightPanelStore";
import { hasCommandForKeyDown } from "~/shortcuts/dispatcher";
import { serverEnvironment } from "~/state/server";

import { fileMarkdownBaseDir } from "../FileMarkdownPreview";
import {
  FileSelectionToolbar,
  type ResolvedFileSelection,
  resolveVisibleSelectionPlacement,
} from "../FileSelectionToolbar";
import type { ReadOnlySourceQuoteSelection } from "../ReadOnlySourcePreview";
import { RenderedMarkdownFind } from "../RenderedMarkdownFind";
import {
  changeFileSaveSession,
  type FilePendingListener,
  useFileSaveSession,
} from "../fileSaveSessions";
import { createPositionMemory, PreviewPositionKey } from "../previewPosition";
import { setProjectFileQueryData } from "../projectFilesQueryState";
import {
  createMarkdownEditor,
  type MarkdownEditorHandle,
  type ReadingPosition,
} from "./createMarkdownEditor";
import { MarkdownEditorWidgets } from "./MarkdownEditorWidgets";
import "./markdownEditor.css";

const savedPositions = createPositionMemory<ReadingPosition>();

const PLAIN_CLICK = {
  metaKey: false,
  ctrlKey: false,
  preventDefault: () => undefined,
  stopPropagation: () => undefined,
};

/** Runs `task` before the first paint of the document, once its blocks have their heights. */
function whenDrawn(editor: MarkdownEditorHandle, view: Window, task: () => void) {
  let frame: number | null = null;
  let cancelled = false;
  void editor.created.then(() => {
    if (!cancelled) frame = view.requestAnimationFrame(task);
  });
  return () => {
    cancelled = true;
    if (frame !== null) view.cancelAnimationFrame(frame);
  };
}

/** The selected text of the document, for the toolbar that quotes it. */
function selectionIn(editor: MarkdownEditorHandle): ResolvedFileSelection | null {
  const { scroller } = editor;
  const selection = scroller.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (editor.element()?.contains(range.commonAncestorContainer) !== true) return null;
  const placement = resolveVisibleSelectionPlacement(
    scroller.getBoundingClientRect(),
    Array.from(range.getClientRects()),
  );
  return (
    placement && {
      placement,
      // Finding the lines can take a parse of the whole text, so it waits until they are needed.
      get range() {
        return editor.selectedLines() ?? { startLine: 1, endLine: 1 };
      },
    }
  );
}

/** A Markdown file that is edited the way it looks, and saves on its own. */
export default function MarkdownEditor({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  workspaceMutationId,
  revealLine,
  revealRequestId,
  onRevealed,
  onPendingChange,
  onQuote,
  onEditorChange,
  onUnsupported,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly onRevealed: () => void;
  readonly onPendingChange: FilePendingListener;
  readonly onQuote: (selection: ReadOnlySourceQuoteSelection) => void;
  /** Hands over what can take the focus, and null once it is gone. */
  readonly onEditorChange: (editor: Pick<MarkdownEditorHandle, "focus"> | null) => void;
  /** The text is too long, or some of it has no place in the document: only its source can be edited. */
  readonly onUnsupported: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const homeDirectory = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.homeDirectory,
  );
  const positionKey = useContext(PreviewPositionKey);
  const [editor, setEditor] = useState<MarkdownEditorHandle | null>(null);
  const openChangeRequestLink = useOpenChangeRequestLink(threadRef);
  const openIssueLink = useOpenIssueLink(threadRef);
  const openWebLink = useOpenLink(threadRef);
  const imageBaseDir = fileMarkdownBaseDir(cwd, relativePath);
  const saveTarget = { environmentId, cwd, relativePath };

  const change = useStableCallback((markdown: string, shown: string) => {
    setProjectFileQueryData(environmentId, cwd, relativePath, markdown, shown);
    changeFileSaveSession(saveTarget, markdown);
  });
  const reportUnsupported = useStableCallback(onUnsupported);
  const reportEditor = useStableCallback(onEditorChange);
  const openLink = useStableCallback((href: string) => {
    if (href.startsWith("#")) {
      editor?.revealHeading(legacyMarkdownFragmentId(decodeMarkdownFragmentId(href)));
      return;
    }
    const file = resolveMarkdownFileLinkMeta(
      normalizeMarkdownLinkHrefKey(href),
      cwd,
      imageBaseDir,
      homeDirectory,
    );
    const path =
      file?.workspaceRelativePath ?? (file && isHostPath(file.filePath) ? file.filePath : null);
    if (file && path !== null) {
      useRightPanelStore
        .getState()
        .openFile(threadRef, resolvePanelFilePath(threadRef, path, cwd), file.line);
    } else if (!openChangeRequestLink(PLAIN_CLICK, href) && !openIssueLink(PLAIN_CLICK, href)) {
      void openWebLink(href).catch(console.error);
    }
  });

  const label = gt`Markdown document`;
  const placeholder = gt`Write something`;
  const readContents = useStableCallback(() => contents);
  const mountDocument = (host: HTMLDivElement | null) => {
    const scroller = host?.parentElement;
    if (!host || !scroller) return;
    const created = createMarkdownEditor({
      host,
      scroller,
      markdown: readContents(),
      math,
      placeholder,
      attributes: {
        class:
          "chat-markdown markdown-editor mx-auto w-full max-w-4xl flex-1 px-6 py-5 text-sm leading-relaxed text-foreground/[calc(90%+var(--appearance-contrast-boost)/10)]",
        "aria-label": label,
        "aria-multiline": "true",
        "data-markdown-editor": "",
      },
      resolveTheme: () => resolveDiffThemeName(getRenderedAppearance()),
      onChange: change,
      onUnsupported: reportUnsupported,
      onOpenLink: openLink,
      isAppShortcut: (event) => isRichTextFormattingShortcut(event) && hasCommandForKeyDown(event),
    });
    setEditor(created);
    let mounted = true;
    void created.created.then(() => mounted && reportEditor(created));
    // A ref leaves before any effect does, so the last edits reach the save session below.
    return () => {
      mounted = false;
      reportEditor(null);
      created.destroy();
      setEditor(null);
    };
  };
  useFileSaveSession(saveTarget, onPendingChange);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the file's text to the editor, which keeps its own document
  useEffect(() => {
    editor?.receive(contents);
  }, [editor, contents]);

  const startsAtLine = useEffectEvent(() => revealLine !== null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the document that ProseMirror drew back to where it was left
  useEffect(() => {
    if (!editor) return;
    return whenDrawn(editor, view, () => {
      const saved = savedPositions.get(positionKey);
      if (saved && !startsAtLine()) editor.returnTo(saved);
    });
  }, [editor, view, positionKey]);

  const revealed = useStableCallback(onRevealed);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the document that ProseMirror drew to a linked line, again for each request
  useEffect(() => {
    if (!editor || revealLine === null) return;
    return whenDrawn(editor, view, () => {
      editor.revealLine(revealLine);
      revealed();
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A second click on the same link asks for the same line again.
  }, [editor, view, revealLine, revealRequestId, revealed]);

  return (
    <RenderedMarkdownFind fileKey={positionKey ?? relativePath} content={contents} rowCount={1}>
      <div
        className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both"
        onScroll={() => {
          const position = editor?.readingPosition();
          if (position) savedPositions.set(positionKey, position);
        }}
      >
        <div ref={mountDocument} data-markdown-find-row={0} className="flex min-h-full flex-col" />
      </div>
      {editor ? (
        <MarkdownEditorWidgets
          editor={editor}
          options={{ cwd, imageBaseDir, threadRef, workspaceMutationId }}
        />
      ) : null}
      <FileSelectionToolbar
        container={editor?.scroller ?? null}
        resetKey={relativePath}
        resolveSelection={() => (editor ? selectionIn(editor) : null)}
        onQuote={() => {
          const lines = editor?.selectedLines();
          if (!lines) return;
          onQuote(lines);
          editor?.run((_ctx, { state, dispatch }) =>
            dispatch(state.tr.setSelection(Selection.near(state.selection.$to, -1))),
          );
        }}
      />
    </RenderedMarkdownFind>
  );
}
