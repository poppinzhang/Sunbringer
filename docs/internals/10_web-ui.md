# Web UI

## Primitives

Use [shared controls](../../apps/web/src/components/ui) through their `variant` and `size` props
(e.g. `<Button variant="destructive">` for a delete action).
Put layout classes on the parent. Never restyle a primitive or imitate it with a raw control.
Add reusable variants to the primitive and keep feature-specific treatments in the feature.
Raw elements suit distinct behavior or geometry such as tabs, resize handles and editor surfaces.

## Styles

Use Tailwind on the owning component. Reserve inline styles for runtime values and global CSS
for what classes cannot reach, such as generated Markdown, shadow roots, animation definitions,
theme variables and browser or Electron integration. Use `@variant dark` and `@variant light`.

## Text direction

Names, titles and comments can be right to left in any interface language. `truncate`,
`line-clamp-*`, tooltips, `Input` and `Textarea` already follow the first letter of their text, so a
call site is readable without a `dir`. Code and monospace text stay left to right.

- Set `dir="ltr"` on a path, file name, command or branch that is not monospace, in a field (a
  search over them too) or cut off on screen. Otherwise a right-to-left folder name moves the file
  name in front of it.
- Set `dir="auto"` on cut-off text that people or agents write. The default is only a fallback
  there: on right-to-left text Safari draws its ellipsis over the first letters. A file name alone in
  a narrow spot, such as a tab, also uses `auto`, or its first word is what gets cut. A wrapped
  tooltip has no ellipsis and needs nothing, nor do `Input` and `Textarea`.

Set `dir={textDirection(text)}` where the first letter is a poor guide or the default does not reach:

- Thread, issue and pull request titles, which often open with an English term. `textDirection` goes
  by most of the words.
- A name inside a longer line, as in "project · machine". Wrap it in `<bdi>` so it cannot reorder
  the text around it.
- Prose that wraps without a clamp.

A `dir` on the element or an ancestor below `<body>` turns the default off; `Input`, `Textarea` and
`TooltipPopup` only look at their own. A field's own side padding flips with its text, so space
reserved for an icon beside it uses `pl`/`pr`, not `ps`/`pe`.

## Composition

Compose existing controls. Turn repeated markup and styling into shared variants or slots.
For composer notices use [ComposerBanner](../../apps/web/src/components/chat/ComposerBanner.tsx).
Its slots own styles, merge `className` with `cn` and spread remaining props. `Root` takes variant
and density. Slots that need a control render `Button`.
[ComposerBannerStack](../../apps/web/src/components/chat/ComposerBannerStack.tsx) owns priority,
expansion and dismissal transitions. Put buttons like Retry in the stack item's `actions`.
Pass `onDismiss` and `dismissLabel` for a labeled `ComposerBanner.Dismiss` button.

## Handlers in large components

V8 gives every closure created in one render a single shared scope. A memoized handler keeps
the scope of the render that created it, and that scope holds the other memoized values of that
render. When handlers in one component change at different times, each keeps an older scope that
holds older handlers, and old renders, with their server config and thread data, stay in memory
for as long as the component is mounted. React Compiler's memoized closures do the same.

In large, long-lived components such as `ChatView` and `ChatComposer`, write handlers as plain
functions and wrap them with [`useStableCallback`](../../apps/web/src/hooks/useStableCallback.ts)
only where they leave the component: props, hook dependency arrays, and effect or memo bodies.
Calls inside the component keep the plain function, so work that resumes after an `await` still
acts on the render it started in. A function that a child calls during render, or after an
`await`, comes from a module-level factory memoized on its inputs, so its closure keeps only
those inputs.

## Thread pop-out windows

[ThreadPopoutHost](../../apps/web/src/components/ThreadPopoutHost.tsx) portals a thread into an
empty desktop window. Keep one React tree so connections, drafts and pending sends stay shared.
Leave a placeholder in the main window. Each thread gets one editor, terminal view and panel.
Keep main-window background throttling off while a pop-out is open. Otherwise Chromium can
freeze every pop-out when the main page is covered. Browsers offer no equivalent control.

- Pin a pop-out to its thread. Side chats leave panels to their parent. Pop-outs hide but retain
  tabs for other conversations. Check `isThreadPoppedOut()` before opening such a tab and open
  the conversation's own page when hidden.
- Call [`resolveThreadOpenRoute(threadRef, thread, fromPopout)`](../../apps/web/src/lib/sideChatPane.ts)
  with the click origin. Focus can change. The helper checks which windows are open. Side chats
  open as tabs unless the parent is popped out or a pop-out links to a side chat with its own window.
- The URL belongs to the main window. A pop-out's router raises the destination window, falling
  back to the main one. Keep local quotes in `threadPopoutStore`. From either origin,
  `openAssistantCitation` sends a quote to its thread's window without navigating the source.

The code runs in one window and the nodes live in another, so:

- The pop-out's document makes its nodes with the main document's `createElement` and similar
  methods, so nodes that React or a library makes stay instances of the main window's `Element`, and
  `instanceof` checks keep working. Markup parsed from `innerHTML` and events do not: a key pressed
  in a pop-out is a `KeyboardEvent` of that window. Key routing uses `isElementOfAnyWindow()`.
  A shadow root can lose its class too: Chromium may collect its JavaScript object and recreate it
  as the pop-out's `ShadowRoot`. Check roots with `isShadowRootOfAnyWindow()`.
- The globals `window` and `document` are the main window's. Code a pop-out can show reads sizes,
  selection, focus and listeners from `useOwnerWindow()` or from an element's `ownerDocument`.
  A shortcut scope a pop-out registers passes its window as `view`.
- A `ResizeObserver` made by the main window reports a pop-out's resize only when the main window
  next draws, which an idle one never does. `observeResize()` uses the element's own window.
- Two chats are mounted at once, each for a different checkout. A listener on the global `window`
  in code both can show makes a key in the main window act on the pop-out's thread. Listen on the
  owner window. A pop-out is not a background thread (`BackgroundThreadContext`): it is in the
  front of its own window.
- State that was one-per-app is one-per-window where a window acts on it: thread find, area focus
  (`workspaceFocus`) and the preview action bus.
- Every portal mounts in `usePortalContainer()`. The `components/ui` popups already do. A bare
  `createPortal(…, document.body)` opens in the main window.
- Toasts draw in the last active window if that window also holds any anchor. Root dialogs
  use `DialogWindow` to stay in the window that opened them and cancel when it closes.
  Each window hosts its own confirmation queue. A terminal close passes its window explicitly
  because focus can move while the app reads settings.
- `openThreadPopout` loads `ChatView` before it lists the window, and the host mounts it without
  `Suspense`. React can delay committing a suspended tree, and
  Tiptap destroys an editor that is not committed right after its first render. A lazy chat
  crashed the composer on the first pop-out of each launch.
- A desktop-hosted browser page is a webview in the main document, and Electron destroys a
  webview that moves. `BrowserSurfaceSlot` does not present it in a pop-out; it offers the way
  back instead.

## Markdown editor

A Markdown file opens as a ProseMirror document, built from Milkdown's parser, schema and presets in
[`files/markdownEditor`](../../apps/web/src/components/files/markdownEditor). People and agents
share that file, so an edit must not reformat what it did not touch. Milkdown's serializer prints
whole blocks in its own style, so the
[codec](../../packages/client-runtime/src/markdownEditor/codec.ts) uses it to see what an edit
changed. It carries that change over to the text of the file and keeps the result if it parses to the
same content. A block is saved as the serializer prints it only when nothing closer reads right.

- What the document cannot edit in place (images, HTML, formulas, bare addresses, link definitions)
  it holds as source text. The rendered result is a decoration that `ChatMarkdown` draws into. A new
  syntax gets the same treatment, because converting it to nodes and back loses how it was written.
- `load` returns null for a text with a part that no block stands for, and the file opens in the
  source editor. A schema that drops such a part in silence deletes it from the file at the next save.
- An attribute that only records how a block was written belongs in `STYLE_ATTRS` in
  [`sameContent.ts`](../../packages/client-runtime/src/markdownEditor/sameContent.ts). Without that,
  the codec takes the author's style for other content and gives it up.
- ProseMirror builds a `DecorationSet` in time that grows with the square of the document. A plugin
  that decorates all of it uses `redecorate` on the blocks that changed.
- A browser joins two blocks by deleting everything between them, also source it does not show, so
  the editor takes every deletion that leaves a text block.

## React Compiler

Every component and hook in `apps/web/src` must compile. Reading refs during render or setting
state in an effect can silently disable optimization for the whole function.
[The coverage test](../../apps/web/src/reactCompilerCoverage.test.ts) catches skips lint misses.

- Do not use manual `useMemo`, `useCallback` or `"use memo"`. If plain calls use a value on both sides
  of a hook, the compiler can withhold its cache. Move plain uses before the hook or inline the helper.
- A `use*` function without a hook caches nothing. Let a derived-value hook read its source hook.
- `try` with `finally` and `throw` inside `try` can cause bailouts. Atom commands resolve to results,
  so cleanup can usually follow the `await`.
- Keep [large-component handlers](#handlers-in-large-components) stable where they leave the component.

A plain call during render is cached by its arguments, even inside an `if` that adjusts state. A
call that reads the clock or the DOM, such as `if (changed) setHeld(deadlineAfter(delayMs))`, then
returns its first answer every later time, and nothing reports it. Read inside the updater:
`setHeld(() => deadlineAfter(delayMs))`.
