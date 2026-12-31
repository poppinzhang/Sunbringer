import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, OwnerWindowContext } from "~/lib/ownerWindow";
import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { FindBar } from "../FindBar";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { ThreadFindBar } from "./ThreadFindBar";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { useChatShortcuts } from "./useChatShortcuts";
import { dismissContextMenu, showContextMenuFallback } from "~/contextMenuFallback";
import { RightPanelSheet } from "../RightPanelSheet";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Popover, PopoverPopup } from "../ui/popover";
import { composerFloatingLayerProps } from "./composerEventScope";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const focusOnMount = (element: HTMLElement | null) => element?.focus();

const ctrl = (key: string, command: KeybindingCommand, shiftKey = false) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey, altKey: false, modKey: false },
});

// Stands in for the right panel's launcher, which needs the whole app around it. Like the
// real one it takes focus, advertises its letters in `data-surface-launcher-keys`, and
// claims one from its own window capture listener unless the key was already handled.
function Launcher(props: { keys: string; received: string[] }) {
  useEffect(() => {
    const claim = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = surfaceShortcutKey(event);
      if (key === null || !props.keys.toLowerCase().includes(key)) return;
      event.preventDefault();
      props.received.push(event.key);
    };
    window.addEventListener("keydown", claim, true);
    return () => window.removeEventListener("keydown", claim, true);
  }, [props.keys, props.received]);
  return (
    <div
      ref={focusOnMount}
      tabIndex={0}
      aria-label="Open a surface"
      data-surface-launcher-keys={props.keys}
    />
  );
}

const stopBindings = DEFAULT_RESOLVED_KEYBINDINGS.filter(
  (binding) => binding.command === "thread.stop",
);

// The chat's shortcut listener registers when the chat mounts, so a launcher that opens
// later registers after it. Tests mount the chat first and add the launcher by rerendering.
function Chat(props: {
  disabled?: boolean;
  composerKeys: string[];
  launcher?: { keys: string; received: string[] };
  finds?: string[];
  toggles?: string[];
  stops?: string[];
  findCloses?: string[];
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
  queued?: string[];
  contextReads?: string[];
  copied?: string[];
  previewFocus?: boolean;
}) {
  useChatShortcuts({
    enabled: !props.disabled,
    keybindings: [
      ...stopBindings,
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
      ctrl("u", "usage.cost"),
      ctrl("c", "thread.copyReference", true),
      ...compileResolvedKeybindingsConfig([
        { key: "mod+e", command: "chat.find", when: "composerFocus" },
        { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage" },
        { key: "alt+arrowup", command: "thread.editQueuedMessage" },
      ]),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: (target) => {
      props.contextReads?.push("read");
      const composer =
        isElementOfAnyWindow(target) &&
        (target.tagName === "TEXTAREA" || target.classList.contains("ProseMirror"));
      return {
        ...shortcutContext,
        previewFocus: props.previewFocus ?? shortcutContext.previewFocus,
        editableFocus: isEditableFocused(target),
        composerFocus: composer,
        composerEmpty: composer && ("value" in target ? !target.value : !target.textContent),
      };
    },
    threadFindActive: props.findCloses !== undefined,
    threadFindKey: "env-1:thread-1",
    // The stand-in composer implements only the methods these shortcut tests invoke.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
        isModelPickerOpen: () => false,
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.copyReference": () => void props.copied?.push("main"),
      "thread.stop": () => void props.stops?.push("main"),
      "thread.steerQueuedMessage": () => void props.queued?.push("main steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("main edit"),
    },
    fallback: (command) =>
      props.scriptsRan ? () => void props.scriptsRan?.push(command) : undefined,
  });
  return props.launcher ? <Launcher {...props.launcher} /> : null;
}

// router: false because the chat shortcuts and the launcher stand-in never navigate.
const options = { router: false } as const;

it("leaves the launcher's letters to the launcher, in either case", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("tT");

  expect(received).toEqual(["t", "T"]);
  expect(composerKeys).toEqual([]);
});

it("still types other letters into the composer while the launcher is open", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual(["a"]);
  expect(received).toEqual([]);
});

it("leaves a non-Latin launcher letter to the launcher by its physical key", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  // Playwright cannot press a key its US layout lacks, so send what a Ukrainian T key sends.
  const event = new KeyboardEvent("keydown", {
    key: "\u0435",
    code: "KeyT",
    bubbles: true,
    cancelable: true,
  });
  (document.activeElement ?? document.body).dispatchEvent(event);

  expect(composerKeys).toEqual([]);
  expect(received).toEqual(["\u0435"]);
});

it.each([
  { key: "b", code: "KeyN", composer: [], launcher: ["b"] },
  { key: "x", code: "KeyB", composer: ["x"], launcher: [] },
  { key: "è", code: "KeyT", composer: ["è"], launcher: [] },
])("routes $key on $code by the typed letter", async ({ key, code, composer, launcher }) => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);

  expect(composerKeys).toEqual(composer);
  expect(received).toEqual(launcher);
});

function UnavailableTerminalCommand({
  command,
  owner,
}: {
  command: KeybindingCommand;
  owner: "drawer" | "right-panel" | null;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: compileResolvedKeybindingsConfig([
      { key: command === "terminal.previous" ? "cmd+shift+[" : "cmd+shift+]", command },
    ]),
    scriptKeybindings: [],
    getShortcutContext: () => ({ ...shortcutContext, terminalFocus: owner !== null }),
    threadFindActive: false,
    composerRef: { current: null },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: { [command]: () => false },
    fallback: () => undefined,
  });
  return (
    <div data-terminal-owner={owner ?? undefined}>
      <input ref={focusOnMount} />
    </div>
  );
}

it.each([
  ["terminal.previous", "drawer", true],
  ["terminal.next", "drawer", true],
  ["terminal.new", "drawer", false],
  ["terminal.previous", "right-panel", true],
  ["terminal.next", "right-panel", true],
  ["terminal.previous", null, false],
  ["terminal.next", null, false],
] as const)("handles unavailable %s with focus owner %s", async (command, owner, prevented) => {
  await using screen = await render(
    <UnavailableTerminalCommand command={command} owner={owner} />,
    options,
  );
  const input = screen.container.querySelector("input")!;
  const received: string[] = [];
  input.addEventListener("keydown", (event) => received.push(event.key));
  const previous = command === "terminal.previous";
  const key = previous ? "{" : "}";
  const event = new KeyboardEvent("keydown", {
    key,
    code: previous ? "BracketLeft" : "BracketRight",
    shiftKey: true,
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(prevented);
  expect(received).toEqual(prevented ? [] : [key]);
});

it("does not hijack typing into the composer while the preview panel has focus", async () => {
  const composerKeys: string[] = [];
  await using _screen = await render(<Chat composerKeys={composerKeys} previewFocus />, options);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual([]);
});

it("reads no context for a key bound only to commands it does not run", async () => {
  const contextReads: string[] = [];
  // Like the environment's real config, which is never empty and may bind project scripts.
  const scriptKeybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+u", command: "usage.cost" },
    { key: "ctrl+r", command: "script.dev.run" },
  ]);
  await using _screen = await render(
    <Chat composerKeys={[]} contextReads={contextReads} scriptKeybindings={scriptKeybindings} />,
    options,
  );

  await userEvent.keyboard("{Control>}u{/Control}");

  expect(contextReads).toEqual([]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ...stopBindings,
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  ctrl("c", "thread.copyReference", true),
  // The default find and queue rules, with ctrl for mod so they match on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
    { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
    { key: "alt+arrowup", command: "thread.editQueuedMessage", when: "composerFocus" },
  ]),
];

// A side chat in the main chat's right panel: only its pane's find and queue, and its composer's
// own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
  queued?: string[];
  copied?: string[];
}) {
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: false,
    embedded: true,
    composerElement,
    keybindings: sideChatKeybindings,
    scriptKeybindings: [],
    getShortcutContext: (target) => ({
      ...shortcutContext,
      previewFocus: isPreviewFocused(),
      editableFocus: isEditableFocused(target),
      composerEmpty: true,
      composerFocus:
        composerElement?.ownerDocument.activeElement?.getAttribute("aria-label") ===
        "Side chat composer",
    }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: {
      current: {
        isModelPickerOpen: () => false,
        toggleModelPicker: () => props.toggles.push("model"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("side"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
      "thread.copyReference": () => void props.copied?.push("side"),
      "chat.find": () => void props.finds?.push("side"),
      "thread.steerQueuedMessage": () => void props.queued?.push("side steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("side edit"),
    },
    fallback: () => undefined,
  });
  return (
    <>
      <div data-preview-panel-mode="inline">
        <div data-side-chat-pane>
          <input aria-label="Side chat find" />
          <div tabIndex={0} aria-label="Side chat timeline">
            Conversation
          </div>
          <Menu>
            <MenuTrigger>Side chat actions</MenuTrigger>
            <MenuPopup>
              <MenuItem>Copy</MenuItem>
            </MenuPopup>
          </Menu>
          <div ref={setComposerElement}>
            <textarea aria-label="Side chat composer" />
          </div>
        </div>
      </div>
      <textarea aria-label="Main composer" />
    </>
  );
}

it("runs a side chat's composer chords only from its composer, and never thread.stop", async () => {
  const toggles: string[] = [];
  const stops: string[] = [];
  await using screen = await render(<SideChat toggles={toggles} stops={stops} />, options);

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

  expect(toggles).toEqual(["model"]);
  expect(stops).toEqual([]);
});

it("opens the side chat's own find for mod+F anywhere in its pane, not the main chat's", async () => {
  const finds: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} finds={finds} />
      <SideChat toggles={[]} stops={[]} finds={finds} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}f{/Control}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}f{/Control}");

  expect(finds).toEqual(["side", "side"]);
});

it("stops its own thread from a thread pop-out window", async () => {
  const popoutStops: string[] = [];
  const mainStops: string[] = [];
  function PopOut() {
    const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
    const view = frame?.contentWindow;
    const [open, setOpen] = useState(true);
    const composerFormRef = useRef<HTMLFormElement>(null);
    return (
      <>
        <Chat composerKeys={[]} stops={mainStops} />
        <iframe title="Pop-out" sandbox="allow-same-origin" ref={setFrame} />
        {view &&
          createPortal(
            <OwnerWindowContext value={view}>
              <form ref={composerFormRef}>
                <Chat composerKeys={[]} stops={popoutStops} />
                <textarea aria-label="Pop-out composer" />
                <input aria-label="Pop-out find" />
              </form>
              {open && (
                <ComposerStashMenu
                  composerFormRef={composerFormRef}
                  entries={[]}
                  stashShortcutLabel={null}
                  onClose={() => setOpen(false)}
                  onRestore={() => {}}
                  onDelete={() => {}}
                />
              )}
            </OwnerWindowContext>,
            view.document.body,
          )}
      </>
    );
  }
  await using screen = await render(<PopOut />, options);

  const frame = screen.getByTitle("Pop-out").element() as HTMLIFrameElement;
  const popout = frame.contentDocument!;
  const composer = popout.querySelector<HTMLElement>("[aria-label='Pop-out composer']")!;
  composer.focus();
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");

  expect(popoutStops).toEqual(["main"]);

  expect(popout.querySelector("[data-composer-stash-drawer]")).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(popout.querySelector("[data-composer-stash-drawer]")).toBeNull();
  expect(popoutStops).toEqual(["main"]);
  popout.querySelector<HTMLElement>("[aria-label='Pop-out find']")!.focus();
  await userEvent.keyboard("{Escape}");
  expect(popoutStops).toEqual(["main"]);
  composer.focus();
  await userEvent.keyboard("{Escape}");
  expect(popoutStops).toEqual(["main", "main"]);
  expect(mainStops).toEqual([]);
});

it("steers and edits the side chat's own queue from its pane, not the main chat's", async () => {
  const queued: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} queued={queued} />
      <SideChat toggles={[]} stops={[]} queued={queued} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");

  expect(queued).toEqual(["side steer", "side edit", "side steer"]);
});

function PortalledPopup(props: { label: string; composerLayer?: boolean }) {
  return createPortal(
    <div {...(props.composerLayer ? composerFloatingLayerProps : undefined)}>
      <input aria-label={props.label} />
    </div>,
    document.body,
  );
}

it("routes shortcuts in portalled popups to the chat that opened them", async () => {
  const toggles: string[] = [];
  const finds: string[] = [];
  const stops: string[] = [];
  const findCloses: string[] = [];
  await using screen = await render(
    <>
      <Chat
        composerKeys={[]}
        toggles={toggles}
        finds={finds}
        stops={stops}
        findCloses={findCloses}
      />
      <SideChat toggles={toggles} stops={stops} finds={finds} />
      <PortalledPopup label="Composer popup" composerLayer />
      <PortalledPopup label="Non-composer popup" />
      {createPortal(<span tabIndex={0} data-base-ui-focus-guard="" />, document.body)}
    </>,
    options,
  );

  // Side chat owns portalled composer floating layers across Base UI focus-guard wraps.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  document.querySelector<HTMLElement>("[data-base-ui-focus-guard]")?.focus();
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}f{/Control}{Escape}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model"]);
    expect(finds).toEqual(["side"]);
  });

  // Focusing the main chat hands composer popups back to the main chat.
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main"]);
    expect(finds).toEqual(["side", "main"]);
  });

  // A menu the side chat opened portals out of its pane and keeps its keys from both chats.
  await userEvent.click(screen.getByRole("button", { name: "Side chat actions" }));
  await expect.element(screen.getByRole("menuitem", { name: "Copy" })).toBeVisible();
  await expect.element(screen.getByRole("menu")).toHaveFocus();
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main"]);
    expect(finds).toEqual(["side", "main"]);
  });
  await expect.element(screen.getByRole("menu")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("menuitem", { name: "Copy" })).not.toBeInTheDocument();

  // Portalled elements that are not popups still route to the main chat.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.click(screen.getByLabelText("Non-composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main"]);
  });

  // Blurring out of the side chat to document.body lets a main shortcut reclaim popup ownership.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main"]);
  });
  (screen.getByLabelText("Composer popup").element() as HTMLElement).focus();
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main", "main"]);
    expect(stops).toEqual([]);
    expect(findCloses).toEqual([]);
  });
});

it("closes the side chat's find for Escape in its find input and elsewhere in its pane", async () => {
  const findCloses: string[] = [];
  await using screen = await render(
    <SideChat toggles={[]} stops={[]} findCloses={findCloses} />,
    options,
  );
  // Stands in for the narrow right panel sheet, which also closes on an Escape that reaches it.
  const sheetEscapes: string[] = [];
  const onSheetKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") sheetEscapes.push("sheet");
  };
  document.addEventListener("keydown", onSheetKeyDown);
  using _sheet = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", onSheetKeyDown),
  };

  await userEvent.click(screen.getByLabelText("Side chat find"));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Escape}");

  expect(findCloses).toEqual(["side", "side"]);
  expect(sheetEscapes).toEqual([]);
});

const ctrlAlt = (key: string, command: KeybindingCommand) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, modKey: false },
});

// The main chat's window listener while focus sits in a side chat pane in its right panel.
function ChatWithSideChatPane(props: { ran: string[] }) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrlAlt("b", "rightPanel.toggle"),
      ctrlAlt("k", "rightPanel.close"),
      ctrlAlt("e", "rightPanel.toggleMaximized"),
      ctrl("j", "terminal.toggle"),
      ctrl("x", "thread.stop", true),
    ],
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.ran.push(`typed ${key}`);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {
      "rightPanel.toggle": () => void props.ran.push("toggle"),
      "rightPanel.close": () => void props.ran.push("close"),
      "rightPanel.toggleMaximized": () => void props.ran.push("maximize"),
      "terminal.toggle": () => void props.ran.push("terminal"),
      "thread.stop": () => void props.ran.push("stop"),
    },
    fallback: () => undefined,
  });
  return (
    <div data-side-chat-pane>
      <div role="region" aria-label="Conversation" tabIndex={0}>
        A side chat message
      </div>
      <textarea aria-label="Message Side chat" />
    </div>
  );
}

it("runs right panel commands from inside a side chat pane, but not thread commands", async () => {
  const ran: string[] = [];
  await using screen = await render(<ChatWithSideChatPane ran={ran} />, options);

  await userEvent.click(screen.getByLabelText("Message Side chat"));
  await userEvent.keyboard("{Control>}{Alt>}BK{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await userEvent.click(screen.getByRole("region", { name: "Conversation" }));
  await userEvent.keyboard("{Control>}{Alt>}B{/Alt}{/Control}");
  await userEvent.keyboard("q");

  expect(ran).toEqual(["toggle", "close", "toggle"]);
});

it("leaves the right panel alone while a context menu has focus", async () => {
  const ran: string[] = [];
  await using _screen = await render(<ChatWithSideChatPane ran={ran} />, options);
  const menu = showContextMenuFallback([{ id: "close", label: "Close" }]);
  try {
    await expect.element(page.getByRole("menu", { name: "Context menu" })).toHaveFocus();
    await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
    await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
    expect(ran).toEqual(["stop"]);
  } finally {
    dismissContextMenu();
    await menu;
  }
});

it("leaves the right panel and terminal alone while a dialog is open", async () => {
  const ran: string[] = [];
  const view = (dialogOpen: boolean) => (
    <>
      <ChatWithSideChatPane ran={ran} />
      <RightPanelSheet open={!dialogOpen} animationDurationMs={0} onClose={() => {}}>
        <div>Panel</div>
      </RightPanelSheet>
      {dialogOpen ? (
        <Dialog open>
          <DialogPopup aria-label="Commit changes">
            <input aria-label="Commit message" />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
  await using screen = await render(view(true), options);
  await expect.element(page.getByLabelText("Commit message")).toHaveFocus();
  await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}j{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop"]));

  await screen.rerender(view(false));
  await expect
    .element(page.getByRole("dialog", { name: "Commit changes" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "Workspace panel" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}j{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop", "toggle", "close", "maximize", "terminal"]));
});

it("lets Escape close the narrow right panel instead of stopping the thread", async () => {
  const ran: string[] = [];
  function ChatWithEscapeStop() {
    const [open, setOpen] = useState(true);
    useChatShortcuts({
      enabled: true,
      keybindings: compileResolvedKeybindingsConfig([{ key: "escape", command: "thread.stop" }]),
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: { current: null },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: { "thread.stop": () => void ran.push("stop") },
      fallback: () => undefined,
    });
    return (
      <RightPanelSheet
        open={open}
        animationDurationMs={0}
        onClose={() => {
          ran.push("close");
          setOpen(false);
        }}
      >
        <button type="button">Close Files</button>
      </RightPanelSheet>
    );
  }
  await using _screen = await render(<ChatWithEscapeStop />, options);
  const panel = page.getByRole("dialog", { name: "Workspace panel" });
  const closeFiles = panel.getByRole("button", { name: "Close Files" });
  (closeFiles.element() as HTMLElement).focus();
  await expect.element(closeFiles).toHaveFocus();

  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() => expect(ran).toEqual(["close"]));
  await expect.element(panel).not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() => expect(ran).toEqual(["close", "stop"]));
});

it.each(["video", "audio"] as const)(
  "leaves keys to a focused %s player with controls",
  async (media) => {
    const composerKeys: string[] = [];
    await using _screen = await render(
      <>
        <Chat composerKeys={composerKeys} />
        {media === "video" ? (
          <video ref={focusOnMount} controls />
        ) : (
          <audio ref={focusOnMount} controls />
        )}
      </>,
      options,
    );

    await userEvent.keyboard(" m");
    expect(composerKeys).toEqual([]);

    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard("a");
    expect(composerKeys).toEqual(["a"]);
  },
);

it("leaves keys alone while a fallback context menu is open", async () => {
  const composerKeys: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={composerKeys} />
      <div ref={focusOnMount} role="menu" data-context-menu="true" tabIndex={-1} />
    </>,
    options,
  );

  await userEvent.keyboard("a");
  expect(composerKeys).toEqual([]);

  await screen.rerender(<Chat composerKeys={composerKeys} />);
  await userEvent.keyboard("a");
  expect(composerKeys).toEqual(["a"]);
});

it("leaves project-script shortcuts alone inside a keybinding capture field", async () => {
  const scriptsRan: string[] = [];
  const prevented: boolean[] = [];
  await using screen = await render(
    <>
      <Chat
        composerKeys={[]}
        scriptKeybindings={[ctrl("y", "script.build.run", true)]}
        scriptsRan={scriptsRan}
      />
      <input
        ref={focusOnMount}
        aria-label="Keybinding"
        data-keybinding-capture=""
        readOnly
        onKeyDown={(event) => {
          if (event.key.toLowerCase() === "y") prevented.push(event.defaultPrevented);
        }}
      />
      <button type="button">Outside</button>
    </>,
    options,
  );

  await userEvent.keyboard("{Control>}{Shift>}Y{/Shift}{/Control}");
  expect(scriptsRan).toEqual([]);
  expect(prevented).toEqual([false]);

  await userEvent.click(screen.getByRole("button", { name: "Outside" }));
  await userEvent.keyboard("{Control>}{Shift>}Y{/Shift}{/Control}");
  expect(scriptsRan).toEqual(["script.build.run"]);
});

it("closes an open menu when modelPicker.toggle opens and toggles the picker off on a second press", async () => {
  function MenuAndPicker() {
    const [open, setOpen] = useState(false);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    useChatShortcuts({
      enabled: true,
      keybindings: [ctrl("m", "modelPicker.toggle", true)],
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: {
        current: {
          isModelPickerOpen: () => open,
          toggleModelPicker: () => setOpen((wasOpen) => !wasOpen),
        } as Partial<ChatComposerHandle> as ChatComposerHandle,
      },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: {},
      fallback: () => undefined,
    });
    return (
      <>
        <Menu>
          <MenuTrigger>Actions</MenuTrigger>
          <MenuPopup>
            <MenuItem>Rename</MenuItem>
          </MenuPopup>
        </Menu>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverPopup initialFocus={searchInputRef}>
            <input ref={searchInputRef} placeholder="Search models..." />
          </PopoverPopup>
        </Popover>
      </>
    );
  }

  await using screen = await render(<MenuAndPicker />, options);
  await userEvent.click(screen.getByRole("button", { name: "Actions" }));
  const item = page.getByRole("menuitem", { name: "Rename" });
  await expect.element(item).toBeVisible();

  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  const searchInput = page.getByPlaceholder("Search models...");
  await expect.element(item).not.toBeInTheDocument();
  await expect.element(searchInput).toHaveFocus();

  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await expect.element(searchInput).not.toBeInTheDocument();
});

it("runs thread.copyReference for the side chat when focus is inside the side chat pane", async () => {
  const copied: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} copied={copied} />
      <SideChat toggles={[]} stops={[]} copied={copied} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");

  expect(copied).toEqual(["side", "main"]);
});

it("runs bare Escape stop only after inner Escape dismissals decline it", async () => {
  const stops: string[] = [];
  const findCloses: string[] = [];
  const props = { composerKeys: [], stops };
  await using screen = await render(
    <>
      <Chat {...props} />
      <button type="button" onKeyDown={(event) => event.preventDefault()}>
        Action
      </button>
    </>,
    options,
  );
  await userEvent.click(screen.getByRole("button", { name: "Action" }));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(<Chat {...props} />);
  window.addEventListener(
    "keydown",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true, once: true },
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(
    <>
      <Chat {...props} />
      <div data-composer-stash-drawer="true" />
    </>,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(<Chat {...props} findCloses={findCloses} />);
  await userEvent.keyboard("{Escape}");
  expect(findCloses).toEqual(["main"]);
  expect(stops).toEqual([]);

  await screen.rerender(
    <>
      <Chat {...props} />
      <textarea aria-label="Composer" />
    </>,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
  const composer = screen.getByLabelText("Composer");
  await userEvent.click(composer);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main", "main"]);
  await composer.fill("draft");
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main", "main"]);
});

it("ignores threadFindActive on a disabled shortcut host when checking bare Escape stop", async () => {
  const stops: string[] = [];
  await using _screen = await render(
    <>
      <Chat composerKeys={[]} disabled findCloses={[]} />
      <Chat composerKeys={[]} stops={stops} />
    </>,
    options,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

it("consumes bare Escape when dismissing a live citation before stopping the run", async () => {
  const stops: string[] = [];
  const request = {
    key: "k1",
    citation: {
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
      text: "quoted answer",
      start: 0,
      end: 13,
      prefix: "",
      suffix: "",
    },
  } as const;
  function Citation({ active }: { active: boolean }) {
    const { target, positioning, onListLoad } = useAssistantCitationTarget({
      request: active ? request : null,
      phase: active ? { _tag: "ready", rowId: "row-1" } : null,
      viewport: null,
      onManualNavigation: () => {},
    });
    return (
      <>
        <Chat composerKeys={[]} stops={stops} />
        <button type="button" onClick={onListLoad}>
          Load list
        </button>
        <button type="button" onClick={target?.onComplete}>
          {target && !positioning ? "Highlighted" : "Complete citation"}
        </button>
      </>
    );
  }
  await using screen = await render(<Citation active={false} />, options);
  await userEvent.click(screen.getByRole("button", { name: "Load list" }));
  await userEvent.click(screen.getByRole("button", { name: "Complete citation" }));
  await screen.rerender(<Citation active />);
  await userEvent.keyboard("{Enter}");
  const highlight = screen.getByRole("button", { name: "Highlighted" });
  await expect.element(highlight).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(highlight).not.toBeInTheDocument();
  expect(stops).toEqual([]);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

function ChatWithFindBar(props: { branchOpens: string[]; steps: number[]; closed?: boolean }) {
  const stepRef = useChatShortcuts({
    enabled: true,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS.filter(
      (binding) => binding.command === "composer.branch",
    ),
    scriptKeybindings: [],
    getShortcutContext: (target) => ({
      ...shortcutContext,
      editableFocus: isEditableFocused(target),
      composerFocus: target instanceof HTMLTextAreaElement,
    }),
    threadFindActive: !props.closed,
    composerRef: { current: null },
    branchToolbarRef: {
      // The stand-in branch toolbar implements only the method this test invokes.
      current: {
        openBranchPicker: () => void props.branchOpens.push("open"),
      } as Partial<BranchToolbarHandle> as BranchToolbarHandle,
    },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <>
      <textarea aria-label="Composer" />
      <ThreadFindBar
        open={!props.closed}
        stepRef={stepRef}
        query="clamp"
        matchCount={4}
        status={null}
        onRetry={() => {}}
        activeIndex={0}
        navigationId={1}
        settled
        focusRequestId={0}
        onQueryChange={() => {}}
        onStep={(step) => props.steps.push(step)}
        onClose={() => {}}
      />
    </>
  );
}

it("runs a custom Cmd+E binding in the composer when Find is closed", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const finds: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} finds={finds} />
      <textarea aria-label="Composer" />
    </>,
    options,
  );
  await userEvent.click(screen.getByLabelText("Composer"));
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(finds).toEqual(["main"]);
});

it("runs a custom Cmd+E binding while conversation text is selected", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const scriptsRan: string[] = [];
  const scriptKeybindings = compileResolvedKeybindingsConfig([
    { key: "mod+e", command: "script.dev.run" },
  ]);
  await using screen = await render(
    <>
      <Chat composerKeys={[]} scriptKeybindings={scriptKeybindings} scriptsRan={scriptsRan} />
      <div data-thread-find-key="env-1:thread-1">
        <p>clamp</p>
      </div>
    </>,
    options,
  );
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(scriptsRan).toEqual(["script.dev.run"]);

  await userEvent.dblClick(screen.getByText("clamp"));
  expect(document.getSelection()?.toString()).toBe("clamp");
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(scriptsRan).toEqual(["script.dev.run", "script.dev.run"]);
});

it.each([
  ["MacIntel", "Meta"],
  ["Linux x86_64", "Control"],
] as const)(
  "steps an open find before the branch picker even after focus leaves the input on %s",
  async (platform, mod) => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const next = `{${mod}>}g{/${mod}}`;
    const previous = `{${mod}>}{Shift>}G{/Shift}{/${mod}}`;
    const branchOpens: string[] = [];
    const steps: number[] = [];
    await using screen = await render(
      <ChatWithFindBar branchOpens={branchOpens} steps={steps} />,
      options,
    );
    await userEvent.click(screen.getByRole("searchbox", { name: "Find in thread" }));
    await userEvent.keyboard(next);
    await userEvent.keyboard(previous);
    expect(steps).toEqual([1, -1]);
    expect(branchOpens).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Previous match" }));
    steps.length = 0;
    await userEvent.keyboard(previous);
    expect(steps).toEqual([-1]);

    const composer = screen.getByRole("textbox", { name: "Composer" });
    await userEvent.click(composer);
    await userEvent.keyboard(next);
    await userEvent.keyboard(previous);
    expect(steps).toEqual([-1, 1, -1]);
    await expect.element(composer).toHaveFocus();
    expect(branchOpens).toEqual([]);

    await screen.rerender(<ChatWithFindBar closed branchOpens={branchOpens} steps={steps} />);
    await userEvent.keyboard(previous);
    expect(branchOpens).toEqual(["open"]);
  },
);

it("leaves Mod+G and Mod+Shift+G to a focused find bar or code search panel", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  const branchOpens: string[] = [];
  const threadSteps: number[] = [];
  const barSteps: boolean[] = [];
  const panelKeys: string[] = [];
  // Like the code editor, whose panel is inside its shadow root.
  const mountSearchPanel = (host: HTMLDivElement | null) => {
    if (!host || host.shadowRoot) return;
    const panel = document.createElement("div");
    panel.dataset.searchPanel = "";
    panel.innerHTML = '<input aria-label="Find in code" /><button>Match case</button>';
    panel.addEventListener("keydown", (event) => panelKeys.push(event.key));
    host.attachShadow({ mode: "open" }).append(panel);
  };
  const view = (closed: boolean) => (
    <>
      <ChatWithFindBar closed={closed} branchOpens={branchOpens} steps={threadSteps} />
      <FindBar
        label="Find in page"
        query="needle"
        countLabel="1/3"
        noResults={false}
        navigationDisabled={false}
        focusRequestId={0}
        onQueryChange={() => {}}
        onStep={(forward) => barSteps.push(forward)}
        onClose={() => {}}
      />
      <div ref={mountSearchPanel} />
    </>
  );
  await using screen = await render(view(true), options);
  for (const closed of [true, false]) {
    await screen.rerender(view(closed));
    barSteps.length = 0;
    await userEvent.click(screen.getByRole("searchbox", { name: "Find in page" }));
    await userEvent.keyboard("{Control>}g{/Control}");
    await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
    expect(barSteps).toEqual([true, false]);

    for (const control of [
      screen.getByRole("textbox", { name: "Find in code" }),
      screen.getByRole("button", { name: "Match case" }),
    ]) {
      panelKeys.length = 0;
      await userEvent.click(control);
      await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
      expect(panelKeys).toContain("G");
    }
  }
  expect(threadSteps).toEqual([]);
  expect(branchOpens).toEqual([]);
});

// The real composer is a ProseMirror editor that leaves an Escape it does not handle unclaimed.
function ProseMirrorComposer() {
  const mount = (element: HTMLDivElement | null) => {
    if (!element) return;
    const schema = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "text*", toDOM: () => ["p", 0] },
        text: {},
      },
    });
    const view = new EditorView(element, {
      state: EditorState.create({ schema }),
      attributes: { "aria-label": "Composer" },
      handleDOMEvents: { keydown: (_view, event) => event.key === "Escape" },
    });
    return () => view.destroy();
  };
  return <div ref={mount} />;
}

it("stops the run on bare Escape from an empty ProseMirror composer", async () => {
  const stops: string[] = [];
  // Like clearing a sidebar thread selection, which listens on window before the chat mounts.
  const claim = (event: KeyboardEvent) => event.preventDefault();
  window.addEventListener("keydown", claim, { once: true });
  using _claim = { [Symbol.dispose]: () => window.removeEventListener("keydown", claim) };
  await using screen = await render(
    <>
      <Chat composerKeys={[]} stops={stops} />
      <ProseMirrorComposer />
    </>,
    options,
  );
  await userEvent.click(screen.getByLabelText("Composer"));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

it("does not type an IME processing key into the composer before composition starts", async () => {
  const composerKeys: string[] = [];
  await using _screen = await render(<Chat composerKeys={composerKeys} />, options);
  const key = new KeyboardEvent("keydown", {
    key: "a",
    code: "KeyA",
    keyCode: 229,
    bubbles: true,
    cancelable: true,
  });
  document.body.dispatchEvent(key);
  expect(key.defaultPrevented).toBe(false);
  expect(composerKeys).toEqual([]);
});

it("keeps Space out of the composer while a video is fullscreen", async () => {
  const composerKeys: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={composerKeys} />
      <video controls aria-label="clip" />
    </>,
    options,
  );
  const video = screen.getByLabelText("clip").element();
  using _fullscreen = vi.spyOn(document, "fullscreenElement", "get").mockReturnValue(video);

  await userEvent.keyboard(" ");

  expect(document.activeElement).toBe(document.body);
  expect(composerKeys).toEqual([]);
});
