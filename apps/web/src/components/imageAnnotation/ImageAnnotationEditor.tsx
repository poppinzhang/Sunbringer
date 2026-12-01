import { useGT } from "gt-react";
import {
  DownloadIcon,
  HandIcon,
  PencilIcon,
  Redo2Icon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { AttachmentImage } from "../media/AttachmentImage";
import { downloadMediaBlob, readMediaBlob } from "../media/mediaContent";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { exportAnnotatedPng, type AnnotationPoint, type ImageAnnotation } from "./drawing";

type EditorProps = {
  src: string;
  name: string;
  mimeType?: string | undefined;
  onClose: () => void;
};

export default function ImageAnnotationEditor(props: EditorProps) {
  return <Editor key={props.src} {...props} />;
}

function Editor({ src, name, mimeType, onClose }: EditorProps) {
  const gt = useGT();
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [readableSrc, setReadableSrc] = useState<string | undefined>(
    src.startsWith("blob:") ? src : undefined,
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [tool, setTool] = useState<ImageAnnotation["kind"]>("rectangle");
  const [actualSize, setActualSize] = useState(false);
  const [pan, setPan] = useState(false);
  const [color, setColor] = useState("#e24636");
  const [history, setHistory] = useState<{ marks: ImageAnnotation[]; count: number }>({
    marks: [],
    count: 0,
  });
  const [exportedMark, setExportedMark] = useState<ImageAnnotation | undefined>(undefined);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [textPoint, setTextPoint] = useState<AnnotationPoint | null>(null);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The canvas needs a readable image, and the editor owns the fetched blob URL until it closes.
  useEffect(() => {
    if (src.startsWith("blob:")) return;
    let active = true;
    let objectUrl: string | undefined;
    async function load() {
      const blob = await readMediaBlob(src);
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setReadableSrc(objectUrl);
    }
    void load().catch(() => {
      if (active) setLoadFailed(true);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);

  const marks = history.marks.slice(0, history.count);
  const textMark: ImageAnnotation | undefined =
    textPoint && text.trim()
      ? { kind: "text", at: textPoint, color, text: text.trim() }
      : undefined;
  const dirty = marks.at(-1) !== exportedMark || text.trim().length > 0;
  const tools = [
    { kind: "rectangle", title: gt("Rectangle"), icon: SquareIcon },
    { kind: "stroke", title: gt("Freehand"), icon: PencilIcon },
    { kind: "text", title: gt("Text annotation"), icon: TypeIcon },
  ] as const;

  function addMark(mark: ImageAnnotation) {
    setHistory((old) => ({
      marks: [...old.marks.slice(0, old.count), mark],
      count: old.count + 1,
    }));
    setExportFailed(false);
  }

  function stepHistory(delta: number) {
    setHistory((old) => ({
      ...old,
      count: Math.max(0, Math.min(old.marks.length, old.count + delta)),
    }));
  }

  function resetText() {
    setTextPoint(null);
    setText("");
  }

  function placeText(point: AnnotationPoint) {
    setTextPoint(point);
    inputRef.current?.focus();
  }

  function requestClose() {
    if (dirty) setConfirmDiscard(true);
    else onClose();
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLInputElement || confirmDiscard) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "z" || key === "y")) {
      event.preventDefault();
      event.stopPropagation();
      stepHistory(key === "y" || event.shiftKey ? 1 : -1);
    }
  }

  async function exportImage() {
    if (!image || exporting) return;
    setExporting(true);
    setExportFailed(false);
    try {
      const png = await exportAnnotatedPng(image, marks);
      const basename =
        name
          .split(/[\\/]/)
          .at(-1)
          ?.replace(/\.[^.]+$/, "") || "image";
      downloadMediaBlob(png, basename + "-annotated.png");
      setExportedMark(marks.at(-1));
    } catch {
      setExportFailed(true);
    }
    setExporting(false);
  }

  const hint = pan
    ? gt("Drag to pan the image.")
    : tool === "rectangle"
      ? gt("Drag to draw a rectangle.")
      : tool === "stroke"
        ? gt("Draw on the image.")
        : gt("Select a point on the image to add text.");

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        details.cancel();
        if (confirmDiscard) setConfirmDiscard(false);
        else requestClose();
      }}
    >
      <DialogPopup
        {...composerFloatingLayerProps}
        variant="media"
        mediaControlsPlacement="inside"
        bottomStickOnMobile={false}
        showCloseButton={false}
        className="row-start-1 h-[min(84dvh,58rem)] w-[min(94vw,82rem)] max-w-full"
        onKeyDown={keyboard}
        finalFocus={() => opener}
      >
        {readableSrc && (
          <AttachmentImage
            hidden
            alt=""
            src={readableSrc}
            name={name}
            mimeType={mimeType}
            onLoad={(event) => setImage(event.currentTarget)}
            onError={() => setLoadFailed(true)}
          />
        )}
        <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-2xl">
          <header className="flex items-center gap-3 border-b px-3 py-2 sm:px-4">
            <div className="min-w-0 flex-1">
              <DialogTitle>{gt("Annotate image")}</DialogTitle>
              <p className="truncate text-xs text-muted-foreground">{name}</p>
            </div>
            <Button
              size="sm"
              disabled={!image || exporting || !!textPoint || confirmDiscard}
              onClick={exportImage}
            >
              <DownloadIcon />
              {gt("Export PNG")}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Close annotation editor")}
              onClick={requestClose}
            >
              <XIcon />
            </Button>
          </header>
          <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1.5 sm:px-3">
            {tools.map(({ kind, title, icon: Icon }) => (
              <Button
                key={kind}
                size="sm"
                variant={!pan && tool === kind ? "secondary" : "ghost"}
                disabled={!image || !!textPoint || confirmDiscard}
                aria-pressed={!pan && tool === kind}
                aria-label={title}
                onClick={() => {
                  setPan(false);
                  setTool(kind);
                }}
              >
                <Icon />
                <span className="max-sm:sr-only">{title}</span>
              </Button>
            ))}
            <label className="relative mx-1 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
              <span
                className="size-4 rounded-full border border-black/20"
                style={{ backgroundColor: color }}
              />
              <input
                type="color"
                aria-label={gt("Annotation color")}
                value={color}
                disabled={confirmDiscard}
                className="absolute inset-0 size-full cursor-pointer opacity-0"
                onChange={(event) => setColor(event.currentTarget.value)}
              />
            </label>
            <div className="ms-auto flex gap-1">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="sm"
                      variant={actualSize ? "secondary" : "ghost"}
                      aria-label={actualSize ? gt("Fit image") : gt("View at actual size")}
                      disabled={!image || !!textPoint || confirmDiscard}
                      onClick={() => {
                        setActualSize(!actualSize);
                        setPan(false);
                      }}
                    />
                  }
                >
                  {actualSize ? gt("Fit image") : "100%"}
                </TooltipTrigger>
                <TooltipPopup>
                  {actualSize ? gt("Fit image") : gt("View at actual size")}
                </TooltipPopup>
              </Tooltip>
              {actualSize && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant={pan ? "secondary" : "ghost"}
                        aria-label={gt("Pan image")}
                        aria-pressed={pan}
                        disabled={!!textPoint || confirmDiscard}
                        onClick={() => setPan(!pan)}
                      />
                    }
                  >
                    <HandIcon />
                  </TooltipTrigger>
                  <TooltipPopup>{gt("Pan image")}</TooltipPopup>
                </Tooltip>
              )}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt("Undo")}
                disabled={!history.count || !!textPoint || confirmDiscard}
                onClick={() => stepHistory(-1)}
              >
                <Undo2Icon />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt("Redo")}
                disabled={history.count === history.marks.length || !!textPoint || confirmDiscard}
                onClick={() => stepHistory(1)}
              >
                <Redo2Icon />
              </Button>
            </div>
          </div>
          <div inert={confirmDiscard} className="relative min-h-0 flex-1 bg-muted/60 p-3 sm:p-5">
            {image ? (
              <AnnotationCanvas
                image={image}
                marks={textMark ? [...marks, textMark] : marks}
                tool={tool}
                actualSize={actualSize}
                panning={pan}
                color={color}
                label={gt("Image annotation canvas")}
                onAddMark={addMark}
                onPlaceText={placeText}
              />
            ) : (
              <p
                role="status"
                className="grid h-full place-content-center text-center text-sm text-muted-foreground"
              >
                {loadFailed
                  ? gt("Could not open this image for annotation.")
                  : gt("Loading image…")}
              </p>
            )}
          </div>
          <footer className="flex min-h-10 flex-wrap items-center gap-2 border-t px-3 py-2 sm:px-4">
            {confirmDiscard ? (
              <>
                <span role="alert" className="me-auto text-sm">
                  {gt("Discard unsaved annotations?")}
                </span>
                <Button size="sm" variant="outline" onClick={() => setConfirmDiscard(false)}>
                  {gt("Keep editing")}
                </Button>
                <Button size="sm" variant="destructive" onClick={onClose}>
                  {gt("Discard")}
                </Button>
              </>
            ) : textPoint ? (
              <form
                className="flex w-full items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!textMark) return;
                  addMark(textMark);
                  resetText();
                }}
              >
                <Input
                  ref={(node) => {
                    inputRef.current = node;
                    node?.focus();
                  }}
                  size="sm"
                  aria-label={gt("Annotation text")}
                  placeholder={gt("Annotation text")}
                  value={text}
                  onChange={(event) => setText(event.currentTarget.value)}
                />
                <Button size="sm" type="submit" disabled={!textMark}>
                  {gt("Add text")}
                </Button>
                <Button size="sm" variant="ghost" onClick={resetText}>
                  {gt("Cancel")}
                </Button>
              </form>
            ) : (
              <>
                <span role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
                  {exportFailed ? gt("Could not export this image as PNG.") : image ? hint : null}
                </span>
                {image && (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {image.naturalWidth} × {image.naturalHeight}
                  </span>
                )}
              </>
            )}
          </footer>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
