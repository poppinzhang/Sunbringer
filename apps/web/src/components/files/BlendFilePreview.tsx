import { BlendPreviewSummary } from "@t3tools/contracts/blendPreview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";
import {
  BLEND_MAX_EXPANDED_BYTES,
  blendPreviewSummaryUrl,
  detectBlendCompression,
  flipRgbaRowsVertically,
  parseBlendPrefix,
  type BlendCompression,
  type BlendRawThumbnail,
} from "@t3tools/shared/blendPreview";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BoxIcon,
  CornerUpLeftIcon,
  FolderOpenIcon,
  Layers2Icon,
  MoveUpRightIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useFormattingLocale } from "~/i18n/I18nProvider";

import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";
import { previewFailureText } from "./previewFailureMessages";

const ModelViewer = lazy(() => import("./ModelViewer"));

const CLIENT_PREFIX_MAX_BYTES = 512 * 1024;
const CLIENT_GZIP_INPUT_MAX_BYTES = 256 * 1024;
const MAX_VISIBLE_SCENES = 4;

type BlendSummaryLoadResult =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly summary: BlendPreviewSummary;
      readonly thumbnailUrl: string | null;
    }
  | {
      readonly status: "local-zstd";
      readonly sizeBytes: number;
    }
  | { readonly status: "invalid" }
  | { readonly status: "error" };

const decodeServerBlendSummary = Schema.decodeUnknownOption(BlendPreviewSummary);

function renderRawThumbnailDataUrl(thumbnail: BlendRawThumbnail): string | null {
  if (typeof document === "undefined" || typeof ImageData === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = thumbnail.width;
  canvas.height = thumbnail.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const topDown = flipRgbaRowsVertically(thumbnail.rgbaBottomUp, thumbnail.width, thumbnail.height);
  const clamped = new Uint8ClampedArray(topDown.byteLength);
  clamped.set(topDown);
  ctx.putImageData(new ImageData(clamped, thumbnail.width, thumbnail.height), 0, 0);
  return canvas.toDataURL("image/png");
}

async function readBoundedPrefix(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return new Uint8Array(buffer, 0, Math.min(buffer.byteLength, maxBytes));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function decompressGzipPrefix(
  input: Uint8Array,
  maxOutputBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== "function") return null;
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const slice = new Uint8Array(Math.min(input.byteLength, CLIENT_GZIP_INPUT_MAX_BYTES));
  slice.set(input.subarray(0, slice.byteLength));
  const writePromise = writer
    .write(slice)
    .then(() => writer.close())
    .catch(() => undefined);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxOutputBytes) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, maxOutputBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      const combined = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        combined.set(c, pos);
        pos += c.byteLength;
      }
      const parsed = parseBlendPrefix(combined);
      if (parsed.status === "complete" || parsed.status === "invalid") {
        await reader.cancel().catch(() => undefined);
        await writer.abort().catch(() => undefined);
        await writePromise;
        return combined;
      }
    }
  } catch {
    if (signal.aborted) throw signal.reason;
  } finally {
    await reader.cancel().catch(() => undefined);
    await writer.abort().catch(() => undefined);
    await writePromise;
  }

  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function loadBlendPrefixFromResponse(
  response: Response,
  fallbackSizeBytes: number | undefined,
  signal: AbortSignal,
): Promise<Exclude<BlendSummaryLoadResult, { readonly status: "loading" }>> {
  const resolvedSize = filePreviewResponseSize(response) ?? fallbackSizeBytes ?? 0;
  const prefix = await readBoundedPrefix(response, CLIENT_PREFIX_MAX_BYTES, signal);
  const compression = detectBlendCompression(prefix);
  if (compression === null) return { status: "invalid" };
  if (compression === "zstd") {
    return { status: "local-zstd", sizeBytes: resolvedSize };
  }

  const uncompressed =
    compression === "none"
      ? prefix
      : await decompressGzipPrefix(prefix, CLIENT_PREFIX_MAX_BYTES, signal);
  if (!uncompressed) return { status: "invalid" };

  const parsed = parseBlendPrefix(uncompressed);
  if (parsed.status === "invalid") return { status: "invalid" };
  if (parsed.status === "need-more-data") {
    if (parsed.header === null) return { status: "invalid" };
    return {
      status: "ready",
      summary: {
        blenderVersion: parsed.header.blenderVersion,
        pointerSize: parsed.header.pointerSize,
        endianness: parsed.header.endianness,
        compression,
        sizeBytes: resolvedSize,
        scenes: parsed.scenes,
        thumbnail: null,
      },
      thumbnailUrl: null,
    };
  }

  const thumbnailUrl = parsed.thumbnail ? renderRawThumbnailDataUrl(parsed.thumbnail) : null;
  return {
    status: "ready",
    summary: {
      blenderVersion: parsed.header.blenderVersion,
      pointerSize: parsed.header.pointerSize,
      endianness: parsed.header.endianness,
      compression,
      sizeBytes: resolvedSize,
      scenes: parsed.scenes,
      thumbnail:
        parsed.thumbnail && thumbnailUrl
          ? {
              width: parsed.thumbnail.width,
              height: parsed.thumbnail.height,
              pngBase64: "",
            }
          : null,
    },
    thumbnailUrl,
  };
}

async function loadBlendSummary(input: {
  readonly src: string;
  readonly sizeBytes?: number | undefined;
  readonly retry: boolean;
  readonly signal: AbortSignal;
}): Promise<Exclude<BlendSummaryLoadResult, { readonly status: "loading" }>> {
  const summaryUrl = blendPreviewSummaryUrl(input.src);
  if (summaryUrl !== null) {
    try {
      const response = await fetch(summaryUrl, {
        signal: input.signal,
        cache: input.retry ? "reload" : "default",
      });
      if (response.status === 422) return { status: "invalid" };
      if (!response.ok) return { status: "error" };
      const contentType = response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType === "application/json") {
        const parsed = Option.getOrNull(decodeServerBlendSummary(await response.json()));
        if (!parsed) return { status: "error" };
        return {
          status: "ready",
          summary: parsed,
          thumbnailUrl: parsed.thumbnail
            ? `data:image/png;base64,${parsed.thumbnail.pngBase64}`
            : null,
        };
      }
      // Download-claim assets stream the raw file instead of a JSON summary; parse only its prefix.
      return await loadBlendPrefixFromResponse(response, input.sizeBytes, input.signal);
    } catch {
      input.signal.throwIfAborted();
      return { status: "error" };
    }
  }

  try {
    const response = await fetch(input.src, { signal: input.signal });
    if (!response.ok) return { status: "error" };
    return await loadBlendPrefixFromResponse(response, input.sizeBytes, input.signal);
  } catch {
    input.signal.throwIfAborted();
    return { status: "error" };
  }
}

export type BlendPreviewStage = "summary" | "3d";

export interface BlendFilePreviewProps {
  readonly src: string;
  readonly name: string;
  readonly sizeBytes?: number | undefined;
  readonly stage?: BlendPreviewStage | undefined;
  readonly onStageChange?: ((stage: BlendPreviewStage) => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onOpenDefault?: (() => void) | undefined;
  readonly onReveal?: (() => void) | undefined;
  readonly revealLabel?: string | undefined;
}

export default function BlendFilePreview(props: BlendFilePreviewProps) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();

  const [localStage, setLocalStage] = useState<BlendPreviewStage>("summary");
  const stage = props.stage ?? localStage;
  const setStage = (next: BlendPreviewStage) => {
    setLocalStage(next);
    props.onStageChange?.(next);
  };
  const [attempt, setAttempt] = useState(0);
  const [loadAnywaySrc, setLoadAnywaySrc] = useState<string | null>(null);
  const [result, setResult] = useState<BlendSummaryLoadResult>({ status: "loading" });
  const loadedKeyRef = useRef<string | null>(null);
  const summaryKey = `${props.src}\0${props.sizeBytes ?? ""}\0${attempt}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch Stage 1 summary metadata or bounded local prefix when the summary view is active.
  useEffect(() => {
    if (stage !== "summary" || loadedKeyRef.current === summaryKey) return;
    const controller = new AbortController();
    setResult({ status: "loading" });
    void loadBlendSummary({
      src: props.src,
      sizeBytes: props.sizeBytes,
      retry: attempt > 0,
      signal: controller.signal,
    }).then(
      (next) => {
        if (controller.signal.aborted) return;
        loadedKeyRef.current = summaryKey;
        setResult(next);
      },
      () => {
        if (!controller.signal.aborted) setResult({ status: "error" });
      },
    );
    return () => controller.abort();
  }, [stage, summaryKey, props.src, props.sizeBytes, attempt]);

  const effectiveSizeBytes =
    result.status === "ready" && result.summary.sizeBytes > 0
      ? result.summary.sizeBytes
      : result.status === "local-zstd" && result.sizeBytes > 0
        ? result.sizeBytes
        : props.sizeBytes;

  const uncompressedExceedsLimit =
    result.status === "ready" &&
    result.summary.compression === "none" &&
    effectiveSizeBytes !== undefined &&
    effectiveSizeBytes > BLEND_MAX_EXPANDED_BYTES;

  if (stage === "3d") {
    if (uncompressedExceedsLimit) {
      return (
        <FileSurfaceFailure
          message={previewFailureText(
            { code: "blend-too-large-expanded", message: "blend-too-large-expanded" },
            messages,
          )}
          actions={
            <>
              <Button type="button" size="xs" variant="outline" onClick={() => setStage("summary")}>
                <CornerUpLeftIcon />
                <T>Back to summary</T>
              </Button>
              {props.onOpenDefault ? (
                <Button type="button" size="xs" variant="outline" onClick={props.onOpenDefault}>
                  <MoveUpRightIcon />
                  {gt({ context: "verb, opens a file" })`Open`}
                </Button>
              ) : null}
            </>
          }
        />
      );
    }

    const allowLargeFile = loadAnywaySrc === props.src;
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <ModelViewer
          key={JSON.stringify([props.src, effectiveSizeBytes, allowLargeFile])}
          src={props.src}
          name={props.name}
          format="blend"
          sizeBytes={effectiveSizeBytes}
          allowLargeFile={allowLargeFile}
          onLoadAnyway={() => setLoadAnywaySrc(props.src)}
          onRetry={props.onRetry}
          onBackToSummary={() => setStage("summary")}
          onOpenDefault={props.onOpenDefault}
        />
      </Suspense>
    );
  }

  if (result.status === "loading") {
    return <FileSurfaceLoading />;
  }

  const localActions =
    props.onOpenDefault || props.onReveal ? (
      <>
        {props.onOpenDefault ? (
          <Button type="button" size="xs" variant="outline" onClick={props.onOpenDefault}>
            <MoveUpRightIcon />
            {gt({ context: "verb, opens a file" })`Open`}
          </Button>
        ) : null}
        {props.onReveal ? (
          <Button type="button" size="xs" variant="outline" onClick={props.onReveal}>
            <FolderOpenIcon />
            {props.revealLabel ??
              gt({ context: "verb, reveals a file in the file manager" })`Reveal`}
          </Button>
        ) : null}
      </>
    ) : null;

  if (result.status === "invalid") {
    return (
      <FileSurfaceFailure
        message={previewFailureText({ code: "blend-invalid", message: "blend-invalid" }, messages)}
        actions={localActions}
      />
    );
  }

  if (result.status === "error") {
    return (
      <FileSurfaceFailure
        message={previewFailureText(
          { code: "blend-summary-failed", message: "blend-summary-failed" },
          messages,
        )}
        onRetry={() => {
          if (props.onRetry) {
            props.onRetry();
          } else {
            setAttempt((value) => value + 1);
          }
        }}
        actions={
          <>
            <Button type="button" size="xs" variant="outline" onClick={() => setStage("3d")}>
              <BoxIcon />
              <T>3D preview</T>
            </Button>
            {localActions}
          </>
        }
      />
    );
  }

  const basename = props.name.split(/[\\/]/).at(-1) || props.name;
  const numberFormat = new Intl.NumberFormat(locale);
  const compressionLabel = (compression: BlendCompression) =>
    compression === "none" ? gt({ context: "file compression type" })`Uncompressed` : compression;

  const summary = result.status === "ready" ? result.summary : null;
  const thumbnailUrl = result.status === "ready" ? result.thumbnailUrl : null;
  const scenes = summary?.scenes ?? [];
  const seenSceneKeys = new Map<string, number>();
  const visibleScenes = scenes.slice(0, MAX_VISIBLE_SCENES).map((scene) => {
    const baseKey = `${scene.name}:${scene.startFrame}:${scene.endFrame}`;
    const occurrence = seenSceneKeys.get(baseKey) ?? 0;
    seenSceneKeys.set(baseKey, occurrence + 1);
    return { scene, key: occurrence === 0 ? baseKey : `${baseKey}#${occurrence}` };
  });
  const extraSceneCount = Math.max(0, scenes.length - visibleScenes.length);

  return (
    <div className="flex min-h-0 flex-1 items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background p-6">
      <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-xl border border-border/70 bg-card/50 p-5 text-center shadow-xs">
        <div className="flex aspect-square w-40 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-radial from-foreground/[0.06] via-muted/40 to-muted/70">
          {thumbnailUrl ? (
            <img
              src={thumbnailUrl}
              alt={gt`Blender preview thumbnail: ${{ name: basename }}`}
              width={summary?.thumbnail?.width}
              height={summary?.thumbnail?.height}
              className="size-full object-contain"
            />
          ) : (
            <div className="flex flex-col items-center gap-2 px-3 text-muted-foreground">
              <BoxIcon className="size-9 opacity-65" />
              <span className="text-2xs leading-snug">
                {result.status === "local-zstd" ? (
                  <T>zstd compressed draft</T>
                ) : (
                  <T>No embedded thumbnail</T>
                )}
              </span>
            </div>
          )}
        </div>

        <div className="flex w-full min-w-0 flex-col items-center gap-2">
          <h2 className="w-full truncate text-sm font-medium text-foreground">{basename}</h2>
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {summary ? (
              <Badge variant="secondary">
                {gt`Blender ${{ version: summary.blenderVersion }}`}
              </Badge>
            ) : null}
            <Badge variant="secondary">
              {compressionLabel(summary ? summary.compression : "zstd")}
            </Badge>
            {effectiveSizeBytes && effectiveSizeBytes > 0 ? (
              <Badge variant="secondary">
                {formatAttachmentSize(effectiveSizeBytes, messages, locale)}
              </Badge>
            ) : null}
          </div>
        </div>

        {visibleScenes.length > 0 ? (
          <div className="w-full rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-left text-xs">
            <div className="mb-1.5 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
              <Layers2Icon className="size-3" />
              <span>
                {gt`${plural(
                  { count: scenes.length },
                  {
                    one: part`${{ formatted: numberFormat.format(scenes.length) }} scene`,
                    other: part`${{ formatted: numberFormat.format(scenes.length) }} scenes`,
                  },
                )}`}
              </span>
            </div>
            <ul className="space-y-1">
              {visibleScenes.map(({ scene, key }) => (
                <li key={key} className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 truncate text-foreground">
                    {scene.name.trim() || gt`Untitled scene`}
                  </span>
                  <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                    {gt`Frames ${{ start: numberFormat.format(scene.startFrame) }}–${{ end: numberFormat.format(scene.endFrame) }}`}
                  </span>
                </li>
              ))}
            </ul>
            {extraSceneCount > 0 ? (
              <p className="mt-1.5 text-2xs text-muted-foreground tabular-nums">
                {gt`${plural(
                  { count: extraSceneCount },
                  {
                    one: part`+${{ formatted: numberFormat.format(extraSceneCount) }} more scene`,
                    other: part`+${{ formatted: numberFormat.format(extraSceneCount) }} more scenes`,
                  },
                )}`}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button type="button" size="sm" onClick={() => setStage("3d")}>
            <BoxIcon />
            <T>3D preview</T>
          </Button>
          {props.onOpenDefault ? (
            <Button type="button" variant="outline" size="sm" onClick={props.onOpenDefault}>
              <MoveUpRightIcon />
              {gt({ context: "verb, opens a file" })`Open`}
            </Button>
          ) : null}
          {props.onReveal ? (
            <Button type="button" variant="outline" size="sm" onClick={props.onReveal}>
              <FolderOpenIcon />
              {props.revealLabel ??
                gt({ context: "verb, reveals a file in the file manager" })`Reveal`}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
