import {
  createCanvas,
  encodeCanvasOnThisThread,
  type Canvas2D,
  type ImageSize,
} from "../../lib/imageCanvas";

export type AnnotationPoint = { readonly x: number; readonly y: number };

export type ImageAnnotation = { readonly color: string } & (
  | { readonly kind: "rectangle"; readonly start: AnnotationPoint; readonly end: AnnotationPoint }
  | { readonly kind: "stroke"; readonly points: ReadonlyArray<AnnotationPoint> }
  | { readonly kind: "text"; readonly at: AnnotationPoint; readonly text: string }
);

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

export function clientPointToImagePoint(
  point: AnnotationPoint,
  bounds: Pick<DOMRect, "left" | "top" | "width" | "height">,
  imageSize: ImageSize,
): AnnotationPoint {
  return {
    x:
      bounds.width > 0
        ? clamp(((point.x - bounds.left) / bounds.width) * imageSize.width, imageSize.width)
        : 0,
    y:
      bounds.height > 0
        ? clamp(((point.y - bounds.top) / bounds.height) * imageSize.height, imageSize.height)
        : 0,
  };
}

function contrastColor(color: string) {
  const channels = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(color);
  if (!channels) return "#ffffff";
  const linear = (channel: string) => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    linear(channels[1]!) * 0.2126 + linear(channels[2]!) * 0.7152 + linear(channels[3]!) * 0.0722;
  return luminance > 0.179 ? "#111111" : "#ffffff";
}

function wrapText(context: Canvas2D["context"], text: string, width: number) {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r\n?|\n/)) {
    let line = "";
    for (const word of paragraph.trim().split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (context.measureText(candidate).width <= width) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const char of word) {
        if (line && context.measureText(line + char).width > width) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}

function drawText(
  context: Canvas2D["context"],
  imageSize: ImageSize,
  annotation: Extract<ImageAnnotation, { kind: "text" }>,
  unit: number,
) {
  if (!annotation.text.trim()) return;
  const padding = 4 * unit;
  const fontSize = 16 * unit;
  const lineHeight = 21 * unit;
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  context.textBaseline = "top";
  context.textAlign = "left";
  const width = Math.max(1, Math.min(imageSize.width, 480 * unit) - 2 * padding);
  const lines = wrapText(context, annotation.text, width);
  const longestLine = lines.reduce(
    (width, line) => Math.max(width, context.measureText(line).width),
    0,
  );
  const boxWidth = Math.min(imageSize.width, longestLine + 2 * padding);
  const boxHeight = lines.length * lineHeight + 2 * padding;
  const x = clamp(annotation.at.x, imageSize.width - boxWidth);
  const y = clamp(annotation.at.y, imageSize.height - boxHeight);
  context.fillStyle = contrastColor(annotation.color);
  context.fillRect(x, y, boxWidth, boxHeight);
  context.fillStyle = annotation.color;
  for (const [index, line] of lines.entries()) {
    context.fillText(line, x + padding, y + padding + index * lineHeight);
  }
}

export function drawImageAnnotations(
  context: Canvas2D["context"],
  imageSize: ImageSize,
  annotations: ReadonlyArray<ImageAnnotation>,
): void {
  const unit = Math.max(0.75, Math.min(imageSize.width, imageSize.height) / 640);
  context.save();
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const annotation of annotations) {
    if (annotation.kind === "text") {
      drawText(context, imageSize, annotation, unit);
      continue;
    }
    context.beginPath();
    if (annotation.kind === "rectangle") {
      const { start, end } = annotation;
      context.rect(start.x, start.y, end.x - start.x, end.y - start.y);
    } else {
      const [first] = annotation.points;
      if (!first) continue;
      if (annotation.points.length === 1) {
        context.fillStyle = contrastColor(annotation.color);
        context.arc(first.x, first.y, 2.5 * unit, 0, Math.PI * 2);
        context.fill();
        context.beginPath();
        context.fillStyle = annotation.color;
        context.arc(first.x, first.y, 1.5 * unit, 0, Math.PI * 2);
        context.fill();
        continue;
      }
      context.moveTo(first.x, first.y);
      for (const point of annotation.points) context.lineTo(point.x, point.y);
    }
    context.lineWidth = 5 * unit;
    context.strokeStyle = contrastColor(annotation.color);
    context.stroke();
    context.lineWidth = 3 * unit;
    context.strokeStyle = annotation.color;
    context.stroke();
  }
  context.restore();
}

export async function exportAnnotatedPng(
  image: HTMLImageElement,
  annotations: ReadonlyArray<ImageAnnotation>,
): Promise<Blob> {
  const size = { width: image.naturalWidth, height: image.naturalHeight };
  if (!size.width || !size.height) throw new Error("Image has not loaded.");
  const target = createCanvas(size.width, size.height, "srgb");
  if (!target) throw new Error("Canvas is unavailable.");
  target.context.drawImage(image, 0, 0, size.width, size.height);
  drawImageAnnotations(target.context, size, annotations);
  const png = await encodeCanvasOnThisThread(target.canvas, "srgb", 1, "image/png");
  if (!png) throw new Error("Could not encode the annotated image.");
  return png;
}
