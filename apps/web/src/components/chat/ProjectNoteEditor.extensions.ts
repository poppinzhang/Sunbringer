import { Extension, InputRule, Node as TiptapNode } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { Fragment, type Node as ProseMirrorNode, type ResolvedPos, Slice } from "@tiptap/pm/model";
import { EditorState, Plugin, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView, NodeView } from "@tiptap/pm/view";

import {
  continueNotePrefix,
  convertNotePrefix,
  describeNotePrefix,
  indentNotePrefix,
  joinNoteLine,
  matchesNoteFormat,
  noteIndentDepth,
  notePrefix,
  outdentNotePrefix,
  parseNoteLines,
  pasteNoteSource,
  serializeNoteLines,
  setNoteChecked,
  type NoteFormatTarget,
  type NoteLine,
  type NoteLineCut,
  type NoteLineFormat,
} from "./ProjectNoteEditor.logic";

const LINE = "noteLine";
const EMPTY_LINE: NoteLine = { prefix: "", text: "" };
// Deeper source indentation still round-trips; it only stops moving further in the narrow panel.
const MAX_VISUAL_INDENT = 5;

export type NoteCommand = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean;

function lineJson({ prefix, text }: NoteLine) {
  return {
    type: LINE,
    attrs: { prefix },
    ...(text === "" ? {} : { content: [{ type: "text", text }] }),
  };
}

export function noteDocJson(value: string) {
  return { type: "doc", content: parseNoteLines(value).map(lineJson) };
}

const prefixOf = (node: ProseMirrorNode) => node.attrs.prefix as string;
const lineOf = (node: ProseMirrorNode): NoteLine => ({
  prefix: prefixOf(node),
  text: node.textContent,
});
const formatOf = (node: ProseMirrorNode) => describeNotePrefix(prefixOf(node));
const isList = (format: NoteLineFormat) => format.kind === "bullet" || format.kind === "task";

export function noteMarkdown(doc: ProseMirrorNode): string {
  const lines: NoteLine[] = [];
  doc.forEach((node) => lines.push(lineOf(node)));
  return serializeNoteLines(lines);
}

function setPrefix(tr: Transaction, pos: number, prefix: string) {
  return tr.setNodeMarkup(pos, undefined, { prefix });
}

interface SelectedLine {
  readonly index: number;
  readonly pos: number;
  readonly node: ProseMirrorNode;
}

function selectedLines(state: EditorState): SelectedLine[] {
  const { $from, $to } = state.selection;
  const first = $from.index(0);
  // Select-all ends after the last line rather than inside it.
  const last = Math.max(first, $to.indexAfter(0) - 1);
  const lines: SelectedLine[] = [];
  let pos = $from.posAtIndex(first, 0);
  for (let index = first; index <= last; index++) {
    const node = state.doc.child(index);
    lines.push({ index, pos, node });
    pos += node.nodeSize;
  }
  return lines;
}

// A format applied across several lines skips the blank ones between them.
function formattableLines(state: EditorState): SelectedLine[] {
  const lines = selectedLines(state);
  const filled = lines.filter(({ node }) => node.content.size > 0 || prefixOf(node) !== "");
  return lines.length > 1 && filled.length > 0 ? filled : lines;
}

/** The block style shared by every selected line, or null for plain or mixed lines. */
export function activeNoteKind(state: EditorState): NoteFormatTarget["kind"] | null {
  const lines = formattableLines(state);
  const kind = formatOf(lines[0]!.node).kind;
  if (kind === "text") return null;
  return lines.every(({ node }) => formatOf(node).kind === kind) ? kind : null;
}

/** Applies `target` to the selected lines, or returns them to plain text when all already have it. */
export function toggleNoteFormat(target: NoteFormatTarget): NoteCommand {
  return (state, dispatch) => {
    const lines = formattableLines(state);
    const active = lines.every(({ node }) => matchesNoteFormat(formatOf(node), target));
    const tr = state.tr;
    for (const { pos, node } of lines) {
      setPrefix(tr, pos, active ? "" : convertNotePrefix(prefixOf(node), target));
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Checks every selected task, or unchecks them when all are already checked. */
export const toggleNoteChecks: NoteCommand = (state, dispatch) => {
  const tasks = selectedLines(state).filter(({ node }) => formatOf(node).kind === "task");
  if (tasks.length === 0) return false;
  const checked = tasks.some(({ node }) => {
    const format = formatOf(node);
    return format.kind === "task" && !format.checked;
  });
  const tr = state.tr;
  for (const { pos, node } of tasks) setPrefix(tr, pos, setNoteChecked(prefixOf(node), checked));
  dispatch?.(tr);
  return true;
};

/**
 * Enter. A list line continues its list, an empty one steps out of it, and a heading is followed
 * by plain text. `plain` (Shift+Enter) always opens a plain line.
 */
export function breakNoteLine(plain = false): NoteCommand {
  return (state, dispatch) => {
    const { selection } = state;
    const tr = state.tr;
    if (!selection.empty) {
      tr.deleteSelection();
    } else if (!plain && selection.$from.depth === 1) {
      const { $from } = selection;
      if ($from.parent.content.size === 0 && isList(formatOf($from.parent))) {
        const prefix = outdentNotePrefix(prefixOf($from.parent)) ?? "";
        dispatch?.(setPrefix(tr, $from.before(), prefix).scrollIntoView());
        return true;
      }
    }
    const $pos = tr.selection.$from;
    if ($pos.depth !== 1) return false;
    const line = $pos.parent;
    const prefix = prefixOf(line);
    const format = describeNotePrefix(prefix);
    const atStart = $pos.parentOffset === 0;
    const atEnd = $pos.parentOffset === line.content.size;
    const next = isList(format) ? continueNotePrefix(prefix) : "";
    if (!plain && atStart && !atEnd && prefix !== "") {
      // The caret stays with its text and the new line opens above it.
      tr.insert($pos.before(), line.type.create({ prefix: next }));
    } else {
      const below = plain || (format.kind === "heading" && atEnd) ? "" : next || prefix;
      tr.split($pos.pos, 1, [{ type: line.type, attrs: { prefix: below } }]);
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Backspace at the start of a styled line removes one indent level, then the style itself. */
export const liftNoteLine: NoteCommand = (state, dispatch) => {
  const { empty, $from } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parentOffset !== 0) return false;
  const prefix = prefixOf($from.parent);
  if (prefix === "") return false;
  dispatch?.(setPrefix(state.tr, $from.before(), outdentNotePrefix(prefix) ?? "").scrollIntoView());
  return true;
};

/**
 * Tab and Shift+Tab on list lines. It reports false when nothing can move, so the key falls
 * through to the browser and keyboard focus can always leave the note.
 */
export function indentNoteLines(direction: 1 | -1): NoteCommand {
  return (state, dispatch) => {
    const lines = selectedLines(state).filter(({ node }) => isList(formatOf(node)));
    const first = lines[0];
    if (!first) return false;
    const tr = state.tr;
    if (direction === 1) {
      // Markdown nests a list line at most one level under the list line above it.
      const above = first.index > 0 ? formatOf(state.doc.child(first.index - 1)) : null;
      if (!above || !isList(above)) return false;
      if (noteIndentDepth(formatOf(first.node)) > noteIndentDepth(above)) return false;
      for (const { pos, node } of lines) setPrefix(tr, pos, indentNotePrefix(prefixOf(node)));
    } else {
      for (const { pos, node } of lines) {
        const outdented = outdentNotePrefix(prefixOf(node));
        if (outdented !== null) setPrefix(tr, pos, outdented);
      }
      if (!tr.docChanged) return false;
    }
    dispatch?.(tr);
    return true;
  };
}

function cutAt($pos: ResolvedPos): NoteLineCut {
  return $pos.depth === 1
    ? { line: lineOf($pos.parent), offset: $pos.parentOffset }
    : { line: EMPTY_LINE, offset: 0 };
}

/** Replaces the selection with pasted Markdown source, one block per pasted line. */
export function insertNoteSource(source: string): NoteCommand {
  return (state, dispatch) => {
    const { $from, $to } = state.selection;
    const { lines, caret } = pasteNoteSource(cutAt($from), cutAt($to), source);
    const nodes = lines.map((line) => state.schema.nodeFromJSON(lineJson(line)));
    const start = $from.depth === 1 ? $from.before() : $from.pos;
    const end = $to.depth === 1 ? $to.after() : $to.pos;
    const tr = state.tr.replaceWith(start, end, nodes);
    let pos = start + 1 + caret.offset;
    for (const node of nodes.slice(0, caret.line)) pos += node.nodeSize;
    dispatch?.(
      tr
        .setSelection(TextSelection.create(tr.doc, pos))
        .scrollIntoView()
        .setMeta("paste", true)
        .setMeta("uiEvent", "paste"),
    );
    return true;
  };
}

// A selection that starts inside a line copies that line's text alone; the block prefix comes
// along only when the line was taken from its start.
function copiedNoteSource(slice: Slice, state: EditorState): string {
  const { $from, $to } = state.selection;
  const fromLineStart =
    $from.parentOffset === 0 &&
    (!$from.sameParent($to) || $to.parentOffset === $to.parent.content.size);
  const lines: string[] = [];
  slice.content.forEach((node, _offset, index) => {
    lines.push(index === 0 && !fromLineStart ? node.textContent : joinNoteLine(lineOf(node)));
  });
  return lines.join("\n");
}

/**
 * Shows `value` in place of the current document with a fresh undo history, so undo cannot bring
 * back the note it replaced.
 */
export function resetNoteDocument(view: EditorView, value: string) {
  const { state } = view;
  const doc = state.schema.nodeFromJSON(noteDocJson(value));
  const head = Math.min(state.selection.head, doc.content.size);
  view.updateState(
    EditorState.create({
      doc,
      plugins: state.plugins,
      selection: Selection.near(doc.resolve(head)),
    }),
  );
  // updateState is silent; an empty transaction tells Tiptap's subscribers the state changed.
  view.dispatch(view.state.tr.setMeta("addToHistory", false));
}

const HEADING_CLASS = {
  1: "text-[1.3em] leading-[1.3] font-semibold text-foreground not-first:mt-2",
  2: "text-[1.15em] leading-[1.35] font-semibold text-foreground not-first:mt-1.5",
  3: "font-semibold text-foreground not-first:mt-1",
} as const;
const BULLET_CLASS =
  "relative ps-[calc(1.375rem+var(--note-indent,0)*1rem)] before:absolute before:start-[calc(0.3125rem+var(--note-indent,0)*1rem)] before:text-muted-foreground before:content-['•']";
const TASK_CLASS = "flex items-start gap-2 ps-[calc(var(--note-indent,0)*1rem)]";
const TASK_BOX_CLASS = "flex h-[1lh] shrink-0 items-center";
const TASK_CHECKBOX_CLASS =
  "grid size-3.5 cursor-pointer appearance-none place-content-center rounded-[.25rem] border border-foreground/40 outline-none transition-colors after:hidden after:h-[0.45rem] after:w-[0.25rem] after:-translate-y-px after:rotate-45 after:border-r-[1.5px] after:border-b-[1.5px] after:border-primary-foreground after:content-[''] checked:border-primary checked:bg-primary checked:after:block focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default";
const TASK_TEXT_CLASS = "min-w-0 flex-1 transition-colors";
const TASK_DONE_CLASS = "text-muted-foreground";
const TASK_CHECKBOX_SELECTOR = "input[data-note-check]";

let taskLabelIds = 0;

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string) {
  const created = document.createElement(tag);
  if (className) created.className = className;
  return created;
}

function setIndent(target: HTMLElement, format: NoteLineFormat) {
  const depth = Math.min(noteIndentDepth(format), MAX_VISUAL_INDENT);
  if (depth > 0) target.style.setProperty("--note-indent", String(depth));
  else target.style.removeProperty("--note-indent");
}

function createLineView(
  node: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let prefix = prefixOf(node);
  const format = describeNotePrefix(prefix);
  if (format.kind !== "task") {
    const dom =
      format.kind === "heading"
        ? element(`h${format.level}`, HEADING_CLASS[format.level])
        : element("div", format.kind === "bullet" ? BULLET_CLASS : "");
    setIndent(dom, format);
    // Any other prefix is another block style, which gets a view of its own.
    return {
      dom,
      contentDOM: dom,
      update: (next) => next.type === node.type && prefixOf(next) === prefix,
    };
  }

  const dom = element("div", TASK_CLASS);
  const box = element("span", TASK_BOX_CLASS);
  const checkbox = element("input", TASK_CHECKBOX_CLASS);
  const content = element("div", TASK_TEXT_CLASS);
  content.id = `project-note-task-${taskLabelIds++}`;
  box.contentEditable = "false";
  checkbox.type = "checkbox";
  checkbox.dataset.noteCheck = "";
  // The caret reaches every task, so the boxes stay out of the tab order; Mod+Enter toggles one.
  checkbox.tabIndex = -1;
  checkbox.setAttribute("aria-labelledby", content.id);
  checkbox.disabled = !view.editable;
  const show = (current: NoteLineFormat) => {
    const checked = current.kind === "task" && current.checked;
    checkbox.checked = checked;
    content.classList.toggle(TASK_DONE_CLASS, checked);
    setIndent(dom, current);
  };
  show(format);
  // Keeps the caret and the editor's focus where they were.
  checkbox.addEventListener("mousedown", (event) => event.preventDefault());
  checkbox.addEventListener("change", () => {
    const pos = getPos();
    if (!view.editable || pos === undefined) {
      checkbox.checked = !checkbox.checked;
      return;
    }
    view.dispatch(setPrefix(view.state.tr, pos, setNoteChecked(prefix, checkbox.checked)));
  });
  box.append(checkbox);
  dom.append(box, content);
  return {
    dom,
    contentDOM: content,
    update(next) {
      if (next.type !== node.type) return false;
      const nextFormat = formatOf(next);
      if (nextFormat.kind !== "task") return false;
      prefix = prefixOf(next);
      show(nextFormat);
      return true;
    },
    stopEvent: (event) => event.target === checkbox,
    ignoreMutation: (mutation) =>
      mutation.type !== "selection" && !content.contains(mutation.target),
  };
}

const NoteDocument = TiptapNode.create({ name: "doc", topNode: true, content: `${LINE}+` });

const NoteText = TiptapNode.create({ name: "text", group: "inline" });

const NoteLineNode = TiptapNode.create({
  name: LINE,
  group: "block",
  content: "text*",
  marks: "",
  // Ctrl/Cmd+click would otherwise node-select and outline the whole line.
  selectable: false,

  addAttributes() {
    return {
      prefix: {
        default: "",
        parseHTML: (source) => source.getAttribute("data-note-prefix"),
        renderHTML: (attributes) => ({ "data-note-prefix": attributes.prefix as string }),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: "[data-note-prefix]",
        contentElement: (source) =>
          (source as HTMLElement).querySelector<HTMLElement>(":scope > span") ??
          (source as HTMLElement),
      },
      { tag: "p" },
    ];
  },

  // Copied HTML: headings stay headings, and list lines carry their Markdown prefix as text so a
  // rich-text target still shows `- [ ] item`.
  renderHTML({ node, HTMLAttributes }) {
    const prefix = prefixOf(node);
    const format = describeNotePrefix(prefix);
    if (format.kind === "heading") return [`h${format.level}`, HTMLAttributes, 0];
    if (format.kind === "text") return ["p", HTMLAttributes, 0];
    return ["p", HTMLAttributes, prefix, ["span", 0]];
  },

  addNodeView() {
    return ({ node, view, getPos }) => createLineView(node, view, getPos);
  },

  // Markdown typed at the start of a line becomes its block: `# `, `- `, then `[ ] ` for a task.
  addInputRules() {
    return [
      new InputRule({
        find: /^(#{1,3}|[-*+]) $/,
        handler: ({ state, range, match }) => {
          const $start = state.doc.resolve(range.from);
          if (prefixOf($start.parent) !== "") return null;
          setPrefix(state.tr.delete(range.from, range.to), $start.before(), `${match[1]} `);
        },
      }),
      new InputRule({
        find: /^\[([ xX]?)\] $/,
        handler: ({ state, range, match }) => {
          const $start = state.doc.resolve(range.from);
          const format = formatOf($start.parent);
          if (format.kind !== "text" && format.kind !== "bullet") return null;
          const list = format.kind === "bullet" ? format : { indent: "", marker: "-" };
          const checked = match[1] === "x" || match[1] === "X";
          setPrefix(
            state.tr.delete(range.from, range.to),
            $start.before(),
            notePrefix({ kind: "task", indent: list.indent, marker: list.marker, checked }),
          );
        },
      }),
    ];
  },
});

const EMPTY_NOTE_ATTRIBUTES: Record<string, string> = { "data-empty": "" };
const NO_ATTRIBUTES: Record<string, string> = {};

function isEmptyNote(doc: ProseMirrorNode): boolean {
  const only = doc.childCount === 1 ? doc.firstChild : null;
  return only !== null && only.content.size === 0 && prefixOf(only) === "";
}

const NoteEditing = Extension.create({
  name: "projectNoteEditing",
  // Ahead of Tiptap's core keymap, whose Enter and Backspace know nothing about line prefixes.
  priority: 1000,

  addKeyboardShortcuts() {
    const run = (command: NoteCommand) => () =>
      command(this.editor.state, (tr) => this.editor.view.dispatch(tr));
    return {
      Enter: run(breakNoteLine()),
      "Shift-Enter": run(breakNoteLine(true)),
      // Right after an automatic format, Backspace brings the typed characters back instead.
      Backspace: () => this.editor.commands.undoInputRule() || run(liftNoteLine)(),
      Tab: run(indentNoteLines(1)),
      "Shift-Tab": run(indentNoteLines(-1)),
      "Mod-Enter": run(toggleNoteChecks),
      "Mod-Alt-1": run(toggleNoteFormat({ kind: "heading", level: 1 })),
      "Mod-Alt-2": run(toggleNoteFormat({ kind: "heading", level: 2 })),
      "Mod-Alt-3": run(toggleNoteFormat({ kind: "heading", level: 3 })),
      "Mod-Shift-8": run(toggleNoteFormat({ kind: "bullet" })),
      "Mod-Shift-9": run(toggleNoteFormat({ kind: "task" })),
      "Mod-z": run(undo),
      "Shift-Mod-z": run(redo),
      "Mod-y": run(redo),
    };
  },

  addProseMirrorPlugins() {
    return [
      history(),
      new Plugin({
        props: {
          attributes: (state) => (isEmptyNote(state.doc) ? EMPTY_NOTE_ATTRIBUTES : NO_ATTRIBUTES),
          // Plain text wins over the clipboard's HTML: the note is Markdown source, not rich text.
          handlePaste: (view, event) => {
            const source = event.clipboardData?.getData("text/plain");
            return source ? insertNoteSource(source)(view.state, view.dispatch) : false;
          },
          clipboardTextSerializer: (slice, view) => copiedNoteSource(slice, view.state),
          clipboardTextParser: (source, _$context, _plain, view) =>
            Slice.maxOpen(
              Fragment.from(
                parseNoteLines(source.replace(/\r\n?/g, "\n")).map((line) =>
                  view.state.schema.nodeFromJSON(lineJson(line)),
                ),
              ),
            ),
        },
        // ProseMirror redraws no node when only `editable` changes, so the checkboxes follow here.
        view: (created) => {
          let editable = created.editable;
          return {
            update(current) {
              if (current.editable === editable) return;
              editable = current.editable;
              for (const checkbox of current.dom.querySelectorAll<HTMLInputElement>(
                TASK_CHECKBOX_SELECTOR,
              )) {
                checkbox.disabled = !editable;
              }
            },
          };
        },
      }),
    ];
  },
});

export const PROJECT_NOTE_EXTENSIONS = [NoteDocument, NoteText, NoteLineNode, NoteEditing];
