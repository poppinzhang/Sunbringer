import { Selection, TextSelection } from "@milkdown/prose/state";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import type { DiffThemeName } from "~/lib/diffRendering";
import { isMacPlatform } from "~/lib/utils";

import { fakeTimers } from "../../../../test/render";
import { createMarkdownEditor, type MarkdownEditorHandle } from "./createMarkdownEditor";
import "./markdownEditor.css";

async function open(markdown: string) {
  const scroller = document.createElement("div");
  // The app's stylesheet hides source and scrolls the panel.
  scroller.innerHTML = "<style>.hidden { display: none }</style><div></div>";
  scroller.style.cssText = "width: 600px; height: 400px; overflow: auto";
  document.body.append(scroller);
  const onChange = vi.fn<(markdown: string, shown: string) => void>();
  const onUnsupported = vi.fn();
  const onOpenLink = vi.fn();
  const editor = createMarkdownEditor({
    host: scroller.querySelector("div")!,
    scroller,
    markdown,
    math: true,
    placeholder: "Write something",
    attributes: { "aria-label": "Document", class: "chat-markdown markdown-editor" },
    resolveTheme: () => "pierre-dark" as DiffThemeName,
    onChange,
    onUnsupported,
    onOpenLink,
    isAppShortcut: () => false,
  });
  await editor.created;
  return {
    editor,
    scroller,
    onChange,
    onUnsupported,
    onOpenLink,
    element: editor.element()!,
    /** What the file says once the editor has reported its edits. */
    saved: () => {
      editor.flush();
      return onChange.mock.lastCall?.[0] ?? markdown;
    },
    [Symbol.dispose]() {
      editor.destroy();
      scroller.remove();
    },
  };
}

function textNode(element: Element, text: string): [Text, number] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.nodeValue!.indexOf(text);
    if (at >= 0) return [node as Text, at + text.length];
  }
  throw new Error(`Nothing shows "${text}".`);
}

/** Puts the caret after `text`, or selects from there up to `end`. */
function select(
  { editor, element }: { editor: MarkdownEditorHandle; element: Element },
  text: string,
  end = text,
) {
  editor.run((_ctx, view) => {
    const at = (place: string) => view.posAtDOM(...textNode(element, place));
    const { doc, tr } = view.state;
    view.dispatch(tr.setSelection(TextSelection.create(doc, at(text), at(end))));
    // 20 ms after it gains focus, ProseMirror undoes a caret move it has not heard of yet.
    using _timers = fakeTimers();
    view.focus();
    vi.runOnlyPendingTimers();
  });
}

const paste = (element: HTMLElement, data: Record<string, string>) => {
  const clipboardData = new DataTransfer();
  for (const [type, value] of Object.entries(data)) clipboardData.setData(type, value);
  element.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
};

const isHidden = (element: HTMLElement, text: string) =>
  textNode(element, text)[0].parentElement!.closest(".hidden") !== null;

const isMac = isMacPlatform(navigator.platform);
const undo = isMac ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";

it("turns typed Markdown into a document and saves it as Markdown", async () => {
  using file = await open("");
  file.element.focus();
  await userEvent.keyboard("# Plan{Enter}Some **bold** and `code`.{Enter}");
  await userEvent.keyboard("- one{Enter}{Tab}deep{Enter}{Enter}[[ ] task{Enter}{Enter}");
  await userEvent.keyboard(
    "See [[docs](./a_(b).md), ![[pic](b.png), $x^2$ and https://c.dev/y_z ok",
  );
  await userEvent.keyboard("{Enter}| Name | Size |{Enter}one{Tab}1{Tab}two");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(file.saved()).toBe(
    [
      "# Plan",
      "Some **bold** and `code`.",
      "- one\n  - deep\n- [ ] task",
      "See [docs](./a_(b).md), ![pic](b.png), $x^2$ and https://c.dev/y_z ok",
      "| Name | Size |\n| ---- | ---- |\n| one  | 1    |\n| two  |      |",
    ].join("\n\n") + "\n",
  );
});

it("reports nothing for a file it only showed", async () => {
  using file = await open("* a\n* b\n\n| x |\n|-|\n| y |\n");
  select(file, "a");
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  file.editor.flush();
  expect(file.onChange).not.toHaveBeenCalled();
});

it("shows the source of a preview while the caret is in it", async () => {
  using file = await open("Area $x^2$ here\n\n```mermaid\nflowchart LR\n```\n\nEnd\n");
  const { element } = file;
  expect([isHidden(element, "$x^2$"), isHidden(element, "flowchart")]).toEqual([true, true]);

  select(file, "Area ");
  expect(isHidden(element, "$x^2$")).toBe(false);
  await userEvent.keyboard("{ArrowRight}y+");
  expect(file.saved()).toContain("Area $y+x^2$ here");

  // The diagram's source comes into view for the caret, and Backspace does not delete it unseen.
  select(file, "End");
  expect(isHidden(element, "$y+x^2$")).toBe(true);
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{Backspace}");
  expect(isHidden(element, "flowchart")).toBe(false);
  await userEvent.keyboard("{Enter}A");
  expect(file.saved()).toContain("```mermaid\nflowchart LR\nA\n```\n\nEnd\n");
  expect(file.editor.previews.getSnapshot().map(({ content }) => content.markdown)).toContain(
    "````mermaid\nflowchart LR\nA\n````",
  );
});

it("keeps the preview of a block when text comes after it", async () => {
  using file = await open("Start\n\n$$\nx\n$$\n");
  const previews = () =>
    file.element.querySelectorAll(":scope > pre.hidden + .markdown-preview-block").length;
  expect(previews()).toBe(1);
  // The empty paragraph below the last block is only there to write in.
  file.editor.run((_ctx, view) => {
    view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
    view.focus();
  });
  await userEvent.keyboard("End{Enter}More");
  expect(file.saved()).toBe("Start\n\n$$\nx\n$$\n\nEnd\n\nMore\n");
  expect(previews()).toBe(1);
});

it("takes a change of the file without losing the caret or the person's undo history", async () => {
  using file = await open("# Plan\n\nOne two\n");
  select(file, "One ");
  await userEvent.keyboard("and ");
  expect(file.saved()).toBe("# Plan\n\nOne and two\n");
  file.editor.receive("# Plan\n\nWritten by an agent.\n\nOne and two\n");
  await userEvent.keyboard("half ");
  expect(file.saved()).toBe("# Plan\n\nWritten by an agent.\n\nOne and half two\n");
  expect(file.onChange.mock.lastCall?.[1]).toBe("# Plan\n\nWritten by an agent.\n\nOne and two\n");
  await userEvent.keyboard(undo + undo);
  expect(file.saved()).toBe("# Plan\n\nWritten by an agent.\n\nOne two\n");
});

it("keeps words that still wait for the input method when the file changes", async () => {
  using file = await open("开头\n\n第二段\n");
  select(file, "开头");
  const compose = (text: string) =>
    cdp().send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await compose("zhong");
  await vi.waitFor(() => expect(file.element.textContent).toContain("开头zhong"));
  file.editor.receive("开头\n\n第二段改了\n");
  expect(file.saved()).toBe("开头\n\n第二段\n");
  await compose("zhongwen");
  await cdp().send("Input.insertText", { text: "中文" });
  // The person's words were first, so the save says what they were written into.
  await vi.waitFor(() =>
    expect(file.onChange).toHaveBeenLastCalledWith("开头中文\n\n第二段\n", "开头\n\n第二段\n"),
  );
});

it.each([
  ["a list after text", "End\n", "End", "- a\n- b", "End\n\n- a\n- b\n"],
  ["a list into a list", "- one\n- two\n", "one", "- a\n- b", "- onea\n- b\n- two\n"],
  ["part of a line", "End\n", "End", " and **more**", "End and **more**\n"],
  ["code", "End\n", "End", "```js\nx\n```", "End\n\n```js\nx\n```\n"],
  ["a word into bold text", "Is **big** now\n", "bi", "gg", "Is **biggg** now\n"],
  ["an address into source", "![a](b.png)\n", "b.png", "?a=1\n", "![a](b.png?a=1)\n"],
])("pastes %s", async (_name, markdown, place, text, expected) => {
  using file = await open(markdown);
  select(file, place);
  paste(file.element, { "text/plain": text });
  expect(file.saved()).toBe(expected);
});

it("links the selected words to a pasted address", async () => {
  using file = await open("Read the docs now\n");
  select(file, "Read ", "the docs");
  paste(file.element, { "text/plain": "https://a.dev/docs" });
  expect(file.saved()).toBe("Read [the docs](https://a.dev/docs) now\n");
});

it("copies all of a file as it was written", async () => {
  const markdown = "* one\n* two\n\n| a |\n|-|\n| b |\n";
  using file = await open(markdown);
  select(file, "one");
  await userEvent.keyboard(isMac ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}");
  const clipboardData = new DataTransfer();
  file.element.dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(clipboardData.getData("text/plain")).toBe(markdown);
});

it.each([
  ["[docs](https://a.dev)", "docs", "https://a.dev"],
  ["See www.a.dev", "a.dev", "http://www.a.dev"],
  ["[docs](javascript:alert(1))", "docs", null],
  ["<javascript:alert(1)>", "alert", null],
])("opens the address of %s", async (markdown, text, address) => {
  using file = await open(markdown);
  const link = page.elementLocator(textNode(file.element, text)[0].parentElement!);
  await userEvent.click(link, { modifiers: [isMac ? "Meta" : "Control"] });
  expect(file.onOpenLink.mock.calls).toEqual(address ? [[address]] : []);
});

it("finds source lines for a selection, and the block for a line", async () => {
  const markdown = "# Plan\n\n- one\n- two\n\n| a |\n| - |\n| b |\n";
  using file = await open(markdown);
  select(file, "on", "tw");
  expect(file.editor.selectedLines()).toEqual({ startLine: 3, endLine: 4, contents: markdown });
  file.editor.revealLine(8);
  expect(file.element.querySelector(".markdown-revealed")?.textContent).toBe("b");
});

it("asks for the source editor when a text is too long", async () => {
  using file = await open("Long text. ".repeat(30_000));
  expect(file.onUnsupported).toHaveBeenCalledOnce();
  expect(file.onChange).not.toHaveBeenCalled();
});
