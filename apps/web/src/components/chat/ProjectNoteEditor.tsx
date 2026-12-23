import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { useGT } from "gt-react";
import { HeadingIcon, ListChecksIcon, ListIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  activeNoteKind,
  noteDocJson,
  noteMarkdown,
  PROJECT_NOTE_EXTENSIONS,
  resetNoteDocument,
  toggleNoteFormat,
} from "./ProjectNoteEditor.extensions";

export interface ProjectNoteEditorProps {
  /** The note as Markdown source. */
  readonly value: string;
  /** Called with the whole note after each edit; `value` is expected to follow it. */
  readonly onChange: (value: string) => void;
  /** Shows the note without letting it change. Its text can still be selected and copied. */
  readonly readOnly?: boolean;
  /** Read-only and dimmed, for a note that cannot be edited right now. */
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
  readonly className?: string;
}

const FORMAT_KINDS = ["heading", "bullet", "task"] as const;

// 16px on touch widths keeps iOS from zooming the page when the note takes focus.
const EDITOR_CLASS =
  "min-h-[2lh] rounded-lg px-2.5 py-1.5 text-base leading-6 text-foreground/90 outline-none wrap-anywhere [&_:is(p,h1,h2,h3)]:[unicode-bidi:plaintext] transition-colors focus:bg-black/[0.035] sm:text-[13px] sm:leading-5 dark:focus:bg-white/[0.07] data-empty:before:pointer-events-none data-empty:before:absolute data-empty:before:start-2.5 data-empty:before:top-1.5 data-empty:before:text-muted-foreground/70 data-empty:before:content-[attr(data-placeholder)]";

/**
 * A quiet Markdown note: headings, bullets and checkboxes look and behave like the real thing while
 * `value` stays plain Markdown source. The caller owns loading and saving.
 */
export function ProjectNoteEditor({
  value,
  onChange,
  readOnly = false,
  disabled = false,
  placeholder,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: ProjectNoteEditorProps) {
  const gt = useGT();
  const editable = !readOnly && !disabled;
  const defaultLabel = gt`Project note`;
  const defaultPlaceholder = gt`Write a note…`;
  const headingLabel = gt({ context: "text style button in a note editor" })`Heading`;
  const bulletLabel = gt`Bulleted list`;
  const taskLabel = gt({ context: "text style button in a note editor" })`Checklist`;

  // The Markdown the document currently holds, so a value the editor emitted is not written back.
  const documentValueRef = useRef(value);
  const [initialContent] = useState(() => noteDocJson(value));
  const editor = useEditor(
    {
      extensions: PROJECT_NOTE_EXTENSIONS,
      content: initialContent,
      editable,
      editorProps: {
        attributes: {
          // Tiptap adds the role only when it creates the view; a later option sync would drop it.
          role: "textbox",
          "aria-multiline": "true",
          ...(ariaLabelledBy
            ? { "aria-labelledby": ariaLabelledBy }
            : { "aria-label": ariaLabel ?? defaultLabel }),
          ...(readOnly ? { "aria-readonly": "true" } : {}),
          ...(disabled ? { "aria-disabled": "true" } : {}),
          "data-placeholder": editable ? (placeholder ?? defaultPlaceholder) : "",
          class: EDITOR_CLASS,
        },
      },
      onUpdate: ({ editor: updated }) => {
        const next = noteMarkdown(updated.state.doc);
        if (next === documentValueRef.current) return;
        documentValueRef.current = next;
        onChange(next);
      },
    },
    [],
  );
  const activeKind = useEditorState({
    editor,
    selector: ({ editor: current }) => activeNoteKind(current.state),
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the editable flag into the ProseMirror view, which Tiptap's own option sync leaves alone
  useLayoutEffect(() => {
    if (editor.isEditable !== editable) editor.setEditable(editable, false);
  }, [editor, editable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a value that changed outside the editor into the ProseMirror document before paint
  useLayoutEffect(() => {
    if (value === documentValueRef.current) return;
    documentValueRef.current = value;
    resetNoteDocument(editor.view, value);
  }, [editor, value]);

  return (
    <div
      data-slot="project-note-editor"
      className={cn(
        "group/note flex min-w-0 flex-col gap-0.5",
        disabled && "opacity-64",
        className,
      )}
    >
      {editable ? (
        <div
          className="flex px-1.5 opacity-55 transition-opacity group-focus-within/note:opacity-100 group-hover/note:opacity-100"
          // A click on a style button must not take the caret out of the note.
          onMouseDown={(event) => event.preventDefault()}
        >
          <ToggleGroup
            aria-label={gt`Note formatting`}
            variant="ghost"
            size="xs"
            value={activeKind ? [activeKind] : []}
            onValueChange={(pressed: ReadonlyArray<unknown>) => {
              // Releasing the pressed style reports an empty group, so it is the one to toggle.
              const kind = FORMAT_KINDS.find((candidate) => candidate === pressed[0]) ?? activeKind;
              if (!kind) return;
              toggleNoteFormat({ kind })(editor.state, (tr) => editor.view.dispatch(tr));
              editor.view.focus();
            }}
          >
            <SharedTooltipTrigger
              render={<Toggle value="heading" aria-label={headingLabel} />}
              label={headingLabel}
            >
              <HeadingIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={<Toggle value="bullet" aria-label={bulletLabel} />}
              label={bulletLabel}
            >
              <ListIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={<Toggle value="task" aria-label={taskLabel} />}
              label={taskLabel}
            >
              <ListChecksIcon className="size-3.5" />
            </SharedTooltipTrigger>
          </ToggleGroup>
        </div>
      ) : null}
      <EditorContent editor={editor} className="max-h-[min(45dvh,24rem)] overflow-y-auto" />
    </div>
  );
}
