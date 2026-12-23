import { useLayoutEffect, useRef, type PointerEvent } from "react";

import { observeResize } from "~/lib/observeResize";
import { isPressMove } from "~/lib/pressPointer";
import {
  clientPointToImagePoint,
  drawImageAnnotations,
  type AnnotationPoint,
  type ImageAnnotation,
} from "./drawing";

type Draft =
  | Extract<ImageAnnotation, { kind: "rectangle" }>
  | { kind: "stroke"; color: string; points: AnnotationPoint[] }
  | { kind: "text" }
  | { kind: "pan"; x: number; y: number; left: number; top: number };

type CanvasPointer = PointerEvent<HTMLCanvasElement>;

function paint(
  canvas: HTMLCanvasElement,
  imageFrame: Element,
  image: HTMLImageElement,
  marks: ReadonlyArray<ImageAnnotation>,
  showImage: boolean,
) {
  const bounds = canvas.getBoundingClientRect();
  const density = Math.min(window.devicePixelRatio, 2);
  const width = Math.round(bounds.width * density);
  const height = Math.round(bounds.height * density);
  if (!width || !height) return;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const imageSize = { width: image.naturalWidth, height: image.naturalHeight };
  const frame = imageFrame.getBoundingClientRect();
  const scaleX = width / bounds.width;
  const scaleY = height / bounds.height;
  ctx.setTransform(
    (frame.width / imageSize.width) * scaleX,
    0,
    0,
    (frame.height / imageSize.height) * scaleY,
    (frame.left - bounds.left) * scaleX,
    (frame.top - bounds.top) * scaleY,
  );
  ctx.clearRect(0, 0, imageSize.width, imageSize.height);
  if (showImage) ctx.drawImage(image, 0, 0, imageSize.width, imageSize.height);
  drawImageAnnotations(ctx, imageSize, marks);
}

export function AnnotationCanvas({
  image,
  marks,
  tool,
  color,
  label,
  actualSize = false,
  panning = false,
  onAddMark,
  onPlaceText,
}: {
  image: HTMLImageElement;
  marks: ReadonlyArray<ImageAnnotation>;
  tool: ImageAnnotation["kind"];
  color: string;
  label?: string;
  actualSize?: boolean;
  panning?: boolean;
  onAddMark: (mark: ImageAnnotation) => void;
  onPlaceText: (point: AnnotationPoint) => void;
}) {
  const backdrop = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const imageFrame = useRef<HTMLDivElement>(null);
  const active = useRef<{ pointerId: number; pointerType: string; draft: Draft } | null>(null);
  const frame = useRef<number | null>(null);
  const imageSize = { width: image.naturalWidth, height: image.naturalHeight };
  const aspect = imageSize.width / imageSize.height;

  const paintDraft = () => {
    const surface = overlay.current;
    const content = imageFrame.current;
    const draft = active.current?.draft;
    if (surface && content) {
      const marks = draft?.kind === "rectangle" || draft?.kind === "stroke" ? [draft] : [];
      paint(surface, content, image, marks, false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resize the canvas backing stores to the displayed image and repaint committed marks before the browser paints.
  useLayoutEffect(() => {
    const surface = backdrop.current;
    const content = imageFrame.current;
    const viewport = scroller.current;
    if (!surface || !content || !viewport) return;
    const redraw = () => {
      paint(surface, content, image, marks, true);
      paintDraft();
    };
    redraw();
    const unobserve = observeResize([surface, content], redraw);
    viewport.addEventListener("scroll", redraw, { passive: true });
    return () => {
      viewport.removeEventListener("scroll", redraw);
      unobserve();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [image, marks, paintDraft]);

  const scheduleDraft = () => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      paintDraft();
    });
  };

  const pointAt = (event: { clientX: number; clientY: number }, bounds: DOMRect) =>
    clientPointToImagePoint({ x: event.clientX, y: event.clientY }, bounds, imageSize);

  const begin = (event: CanvasPointer) => {
    if (event.button !== 0 || active.current) return;
    const viewport = scroller.current;
    const content = imageFrame.current;
    if (!viewport || !content) return;
    const at = pointAt(event, content.getBoundingClientRect());
    let draft: Draft;
    if (panning) {
      draft = {
        kind: "pan",
        x: event.clientX,
        y: event.clientY,
        left: viewport.scrollLeft,
        top: viewport.scrollTop,
      };
    } else if (tool === "rectangle") draft = { kind: tool, color, start: at, end: at };
    else if (tool === "stroke") draft = { kind: tool, color, points: [at] };
    else draft = { kind: "text" };
    active.current = { pointerId: event.pointerId, pointerType: event.pointerType, draft };
    event.currentTarget.setPointerCapture(event.pointerId);
    scheduleDraft();
  };

  const update = (event: CanvasPointer) => {
    const drag = active.current;
    const content = imageFrame.current;
    if (!drag || !isPressMove(drag, event) || !content) return;
    const { draft } = drag;
    if (draft.kind === "pan") {
      scroller.current?.scrollTo(
        draft.left + draft.x - event.clientX,
        draft.top + draft.y - event.clientY,
      );
      return;
    }
    const bounds = content.getBoundingClientRect();
    if (draft.kind === "rectangle") {
      drag.draft = { ...draft, end: pointAt(event, bounds) };
    } else if (draft.kind === "stroke") {
      const append = (sample: { clientX: number; clientY: number }) => {
        const point = pointAt(sample, bounds);
        const previous = draft.points[draft.points.length - 1]!;
        if (point.x !== previous.x || point.y !== previous.y) draft.points.push(point);
      };
      for (const sample of event.nativeEvent.getCoalescedEvents?.() ?? []) append(sample);
      append(event);
    }
    scheduleDraft();
  };

  const finish = (event: CanvasPointer) => {
    const drag = active.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    update(event);
    active.current = null;
    const { draft } = drag;
    if (draft.kind === "pan") return;
    if (draft.kind === "text") {
      const content = imageFrame.current;
      if (content) onPlaceText(pointAt(event, content.getBoundingClientRect()));
    } else if (
      draft.kind === "stroke" ||
      (draft.start.x !== draft.end.x && draft.start.y !== draft.end.y)
    ) {
      onAddMark(draft);
    }
    paintDraft();
  };

  const cancel = (event: CanvasPointer) => {
    if (active.current?.pointerId !== event.pointerId) return;
    active.current = null;
    paintDraft();
  };

  return (
    <div
      ref={scroller}
      className="size-full min-h-0 min-w-0 overflow-auto overscroll-contain [container-type:size]"
    >
      <div className="grid min-h-full w-max min-w-full place-items-center">
        <div
          ref={imageFrame}
          style={{
            width: actualSize ? imageSize.width : `min(100cqw, ${aspect * 100}cqh)`,
            height: actualSize ? imageSize.height : `min(100cqh, ${100 / aspect}cqw)`,
          }}
        >
          {/* A viewport-sized backing store keeps long screenshots at full detail while scrolling. */}
          <div className="sticky top-0 left-0 h-[min(100%,100cqh)] w-[min(100%,100cqw)]">
            <canvas ref={backdrop} className="absolute inset-0 size-full" aria-hidden="true" />
            <canvas
              ref={overlay}
              role="img"
              aria-label={label ?? image.alt}
              className={`absolute inset-0 size-full touch-none select-none ${panning ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair"}`}
              onPointerDown={begin}
              onPointerMove={update}
              onPointerUp={finish}
              onPointerCancel={cancel}
              onLostPointerCapture={cancel}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
