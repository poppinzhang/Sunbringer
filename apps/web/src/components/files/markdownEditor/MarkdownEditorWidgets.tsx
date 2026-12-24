import type { CmdKey } from "@milkdown/core";
import { commandsCtx } from "@milkdown/core";
import { removeLinkCommand, setLinkCommand } from "@milkdown/preset-commonmark";
import {
  addColAfterCommand,
  addColBeforeCommand,
  addRowAfterCommand,
  addRowBeforeCommand,
} from "@milkdown/preset-gfm";
import type { Command } from "@milkdown/prose/state";
import { deleteColumn, deleteRow, deleteTable, selectedRect } from "@milkdown/prose/tables";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, EllipsisIcon, ExternalLinkIcon, Link2OffIcon } from "lucide-react";
import { type ComponentProps, memo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { languageOfInfoString } from "~/composer-code-languages";
import ChatMarkdown from "~/components/ChatMarkdown";
import { ComposerCodeBlockLanguagePicker } from "~/components/chat/ComposerCodeBlockLanguagePicker";
import { MarkdownAlertTitle } from "~/components/chat/MarkdownAlert";
import { extractFenceTitle } from "~/components/chat/MarkdownCodeBlock.logic";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useRenderedAppearance } from "~/hooks/useTheme";

import type { MarkdownEditorHandle, MarkdownSelection } from "./createMarkdownEditor";
import type { CodeBlockContent } from "./nodeViews";
import type { PreviewContent } from "./sourcePreviews";
import { alertKind } from "./sourceRanges.logic";
import type { WidgetStore } from "./widgetStore";

type RenderOptions = Pick<
  ComponentProps<typeof ChatMarkdown>,
  "cwd" | "imageBaseDir" | "threadRef" | "workspaceMutationId"
>;

function useWidgets<Content>(store: WidgetStore<Content>) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

const Preview = memo(function Preview({
  content,
  options,
}: {
  readonly content: PreviewContent;
  readonly options: RenderOptions;
}) {
  return content.kind === "alert" ? (
    <MarkdownAlertTitle kind={alertKind(content.source)} />
  ) : (
    <ChatMarkdown {...options} text={content.markdown} inline={!content.block} />
  );
});

function CodeBlockHeader({ content }: { readonly content: CodeBlockContent }) {
  const gt = useGT();
  const theme = useRenderedAppearance();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1200 });
  const copyLabel = isCopied ? gt`Copied` : gt`Copy code`;
  const title = extractFenceTitle(content.meta ?? undefined);
  return (
    <div className="chat-markdown-codeblock-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none">
      <span className="flex min-w-0 items-center gap-2">
        <ComposerCodeBlockLanguagePicker
          language={languageOfInfoString(content.language)}
          theme={theme}
          disabled={false}
          onChange={content.setLanguage}
        />
        {title ? (
          <span dir="ltr" className="truncate font-mono text-2xs">
            {title}
          </span>
        ) : null}
      </span>
      <SharedTooltipTrigger
        label={copyLabel}
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            onClick={() => copyToClipboard(content.readCode())}
            aria-label={copyLabel}
          />
        }
      >
        {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
      </SharedTooltipTrigger>
    </div>
  );
}

function LinkControls({
  editor,
  link,
}: {
  readonly editor: MarkdownEditorHandle;
  readonly link: NonNullable<MarkdownSelection["link"]>;
}) {
  const gt = useGT();
  const [href, setHref] = useState(link.href);
  const [dismissed, setDismissed] = useState(false);
  const save = () => {
    const address = href.trim();
    if (address !== "" && address !== link.href) {
      editor.run((ctx) => ctx.get(commandsCtx).call(setLinkCommand.key, { href: address }));
    }
  };
  return (
    <Popover
      open={!dismissed}
      onOpenChange={(_open, { reason }) => {
        // The caret decides when these close, except when the person sends them away.
        if (reason !== "escape-key") return;
        setDismissed(true);
        editor.focus();
      }}
    >
      <PopoverPopup
        anchor={link.element}
        side="bottom"
        align="start"
        padding="none"
        width="md"
        initialFocus={false}
        finalFocus={false}
        aria-label={gt`Link address`}
        data-markdown-link-controls=""
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return;
          if (!dismissed) save();
          editor.leaveLinkControls(event.relatedTarget);
        }}
      >
        <form
          className="p-1"
          onSubmit={(event) => {
            event.preventDefault();
            save();
            editor.focus();
          }}
        >
          <InputGroup variant="ghost">
            <InputGroupInput
              size="sm"
              dir="ltr"
              type="text"
              aria-label={gt`Link address`}
              placeholder={gt`Link address`}
              spellCheck={false}
              autoComplete="off"
              value={href}
              onChange={(event) => setHref(event.target.value)}
            />
            <InputGroupAddon align="inline-end">
              <SharedTooltipTrigger
                label={gt`Open link`}
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Open link`}
                    onClick={() => editor.openLink(link.href)}
                  />
                }
              >
                <ExternalLinkIcon />
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                label={gt`Remove link`}
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Remove link`}
                    onClick={() => {
                      editor.run((ctx) => ctx.get(commandsCtx).call(removeLinkCommand.key));
                      editor.focus();
                    }}
                  />
                }
              >
                <Link2OffIcon />
              </SharedTooltipTrigger>
            </InputGroupAddon>
          </InputGroup>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

/** Alignment belongs to a column in Markdown, so all of its cells get it. */
const alignColumns =
  (alignment: "left" | "center" | "right"): Command =>
  (state, dispatch) => {
    const { map, tableStart, left, right } = selectedRect(state);
    const { tr } = state;
    for (const [index, cell] of map.map.entries()) {
      const column = index % map.width;
      if (column >= left && column < right) {
        tr.setNodeAttribute(tableStart + cell, "alignment", alignment);
      }
    }
    dispatch?.(tr);
    return true;
  };

function TableMenu({ editor }: { readonly editor: MarkdownEditorHandle }) {
  const gt = useGT();
  const [table, setTable] = useState({ inHeader: false, rows: 0, columns: 0 });
  const label = gt`Table options`;
  const call = (command: { readonly key: CmdKey<undefined> }) =>
    editor.run((ctx) => ctx.get(commandsCtx).call(command.key));
  const run = (command: Command) => editor.run((_ctx, view) => command(view.state, view.dispatch));
  return (
    <Menu
      onOpenChange={(open) => {
        if (!open) return;
        editor.run((_ctx, { state }) => {
          const { top, map } = selectedRect(state);
          setTable({ inHeader: top === 0, rows: map.height, columns: map.width });
        });
      }}
    >
      <SharedTooltipTrigger
        label={label}
        render={
          <MenuTrigger
            render={
              <Button type="button" variant="ghost-muted" size="icon-xs" aria-label={label} />
            }
          />
        }
      >
        <EllipsisIcon className="size-3.5" />
      </SharedTooltipTrigger>
      <MenuPopup align="end" finalFocus={() => editor.element()}>
        <MenuItem disabled={table.inHeader} onClick={() => call(addRowBeforeCommand)}>
          <T>Insert row above</T>
        </MenuItem>
        <MenuItem onClick={() => call(addRowAfterCommand)}>
          <T>Insert row below</T>
        </MenuItem>
        <MenuItem onClick={() => call(addColBeforeCommand)}>
          <T>Insert column left</T>
        </MenuItem>
        <MenuItem onClick={() => call(addColAfterCommand)}>
          <T>Insert column right</T>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => run(alignColumns("left"))}>
          <T>Align left</T>
        </MenuItem>
        <MenuItem onClick={() => run(alignColumns("center"))}>
          <T>Align center</T>
        </MenuItem>
        <MenuItem onClick={() => run(alignColumns("right"))}>
          <T>Align right</T>
        </MenuItem>
        <MenuSeparator />
        <MenuItem disabled={table.inHeader || table.rows <= 2} onClick={() => run(deleteRow)}>
          <T>Delete row</T>
        </MenuItem>
        <MenuItem disabled={table.columns <= 1} onClick={() => run(deleteColumn)}>
          <T>Delete column</T>
        </MenuItem>
        <MenuItem variant="destructive" onClick={() => run(deleteTable)}>
          <T>Delete table</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Everything React draws into the document that ProseMirror keeps. */
export function MarkdownEditorWidgets({
  editor,
  options,
}: {
  readonly editor: MarkdownEditorHandle;
  readonly options: RenderOptions;
}) {
  const previews = useWidgets(editor.previews);
  const codeBlocks = useWidgets(editor.codeBlocks);
  const { link, tableTools } = useSyncExternalStore(
    editor.selection.subscribe,
    editor.selection.getSnapshot,
  );
  return (
    <>
      {previews.map(({ id, element, content }) =>
        createPortal(<Preview content={content} options={options} />, element, `preview:${id}`),
      )}
      {codeBlocks.map(({ id, element, content }) =>
        createPortal(<CodeBlockHeader content={content} />, element, `code:${id}`),
      )}
      {tableTools ? createPortal(<TableMenu editor={editor} />, tableTools) : null}
      {link ? <LinkControls key={`${link.from}:${link.href}`} editor={editor} link={link} /> : null}
    </>
  );
}
