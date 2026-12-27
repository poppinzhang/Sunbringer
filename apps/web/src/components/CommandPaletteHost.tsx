import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  isCommandPalettePopupMounted,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type { CommandPaletteReturnContext } from "./CommandPalette.logic";
import { CommandDialog } from "./ui/command";

const LazyCommandPaletteDialog = lazy(() =>
  import("./CommandPalette").then((module) => ({
    default: module.CommandPaletteDialog,
  })),
);

const ImageAnnotationEditor = lazy(() => import("./imageAnnotation/ImageAnnotationEditor"));

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  const [dialogMounted, setDialogMounted] = useState(state.open);
  if (state.open && !dialogMounted) {
    setDialogMounted(true);
  }
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const [localImage, setLocalImage] = useState<{
    name: string;
    src: string;
    mimeType: string;
    returnFocus: HTMLElement | boolean;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The editor owns this local file URL until it closes or the shell unmounts.
  useEffect(() => {
    if (localImage) return () => URL.revokeObjectURL(localImage.src);
  }, [localImage]);
  const submenuEscapeRef = useRef<(() => boolean) | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          // Held Escape emits repeat keydowns; only a fresh press should step back or close.
          if (!open && eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            eventDetails.cancel();
            return;
          }
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            dispatchCommandPalette({ _tag: "BackToCommand" });
            return;
          }
          if (
            !open &&
            eventDetails.reason === "escape-key" &&
            state.mode === "command" &&
            submenuEscapeRef.current?.()
          ) {
            eventDetails.cancel();
            return;
          }
          const closedBeforePopupMounted = !open && !isCommandPalettePopupMounted();
          setOpen(open);
          if (closedBeforePopupMounted) {
            requestAnimationFrame(() => {
              if (useCommandPaletteStore.getState().open || isCommandPalettePopupMounted()) return;
              const target = getCommandPaletteReturnFocus();
              if (target instanceof HTMLElement && target.isConnected) {
                target.focus();
              }
            });
          }
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        {dialogMounted ? (
          <Suspense fallback={null}>
            <LazyCommandPaletteDialog
              mode={state.mode}
              session={state.session}
              openIntent={state.openIntent}
              setOpen={setOpen}
              openChildSearch={openChildSearch}
              initialContext={state.restoredSearch}
              onAnnotateFile={(file) => {
                setLocalImage({
                  name: file.name,
                  src: URL.createObjectURL(file),
                  mimeType: file.type,
                  returnFocus: getCommandPaletteReturnFocus(),
                });
                setOpen(false);
              }}
              submenuEscapeRef={submenuEscapeRef}
            />
          </Suspense>
        ) : null}
      </CommandDialog>
      {localImage && (
        <Suspense fallback={null}>
          <ImageAnnotationEditor
            src={localImage.src}
            name={localImage.name}
            mimeType={localImage.mimeType}
            onClose={() => {
              flushSync(() => setLocalImage(null));
              if (
                localImage.returnFocus instanceof HTMLElement &&
                localImage.returnFocus.isConnected
              ) {
                localImage.returnFocus.focus({ preventScroll: true });
              }
            }}
          />
        </Suspense>
      )}
    </ComposerHandleContext>
  );
}
