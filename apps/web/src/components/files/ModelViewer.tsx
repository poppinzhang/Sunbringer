import {
  isBlendLoadError,
  parseBlendModel,
  type BlendLoadErrorCode,
} from "@t3tools/client-runtime/model/blend-parser";
import {
  isFbxLoadError,
  parseFbxModel,
  type FbxLoadErrorCode,
} from "@t3tools/client-runtime/model/fbx-parser";
import {
  createGlbViewer,
  isGlbLoadError,
  type GlbLoadErrorCode,
  type GlbModelStats,
  type GlbViewer,
  type GlbViewerOptions,
  type ModelParser,
} from "@t3tools/client-runtime/model/glb-viewer";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BoxIcon,
  CornerUpLeftIcon,
  Grid3x3Icon,
  MoveUpRightIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
} from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import type { MessageResolver } from "~/i18n/messages";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";

import { FileSurfaceAction, FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import {
  previewErrorText,
  previewFailureText,
  type PreviewFailureCode,
} from "./previewFailureMessages";
import { readBoundedDocument } from "./readBoundedDocument";

export const MODEL_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

const GLB_ERROR_CODES: Record<GlbLoadErrorCode, PreviewFailureCode> = {
  "invalid-glb": "model-invalid",
  "unsupported-glb-version": "model-unsupported-version",
  "external-resource-blocked": "model-external-resource",
  "unsupported-ktx2": "model-unsupported-ktx2",
  "decoder-unavailable": "model-decoder-unavailable",
};

const NON_RETRYABLE_GLB_ERRORS = new Set<GlbLoadErrorCode>([
  "invalid-glb",
  "unsupported-glb-version",
  "external-resource-blocked",
  "unsupported-ktx2",
]);

const BLEND_ERROR_CODES: Record<BlendLoadErrorCode, PreviewFailureCode> = {
  "blend-invalid": "blend-invalid",
  "blend-too-large-expanded": "blend-too-large-expanded",
  "blend-empty": "blend-empty",
  "blend-parse-failed": "blend-parse-failed",
};

const FBX_ERROR_CODES: Record<FbxLoadErrorCode, PreviewFailureCode> = {
  "fbx-invalid": "fbx-invalid",
  "fbx-unsupported-version": "fbx-unsupported-version",
  "fbx-too-large-expanded": "fbx-too-large-expanded",
  "fbx-empty": "fbx-empty",
  "fbx-timeout": "fbx-timeout",
};

export type ModelFormat = "glb" | "blend" | "fbx";

const PARSERS: Partial<Record<ModelFormat, ModelParser>> = {
  blend: parseBlendModel,
  fbx: parseFbxModel,
};

function tryCreateModelViewer(options: GlbViewerOptions): GlbViewer | null {
  try {
    return createGlbViewer(options);
  } catch {
    return null;
  }
}

function resolveModelFailure(
  cause: unknown,
  resolve: MessageResolver,
): { readonly message: string; readonly retryable: boolean } {
  if (isGlbLoadError(cause)) {
    const code = GLB_ERROR_CODES[cause.code];
    return {
      message: previewFailureText({ code, message: code }, resolve),
      retryable: !NON_RETRYABLE_GLB_ERRORS.has(cause.code),
    };
  }
  if (isBlendLoadError(cause)) {
    const code = BLEND_ERROR_CODES[cause.code];
    return {
      message: previewFailureText({ code, message: code }, resolve),
      retryable: false,
    };
  }
  if (isFbxLoadError(cause)) {
    const code = FBX_ERROR_CODES[cause.code];
    return {
      message: previewFailureText({ code, message: code }, resolve),
      retryable: cause.code === "fbx-timeout",
    };
  }
  return {
    message: previewErrorText(
      cause,
      previewFailureText({ code: "preview-failed", message: "preview-failed" }, resolve),
      resolve,
    ),
    retryable: true,
  };
}

export interface ModelViewerProps {
  readonly src: string;
  readonly name: string;
  readonly format?: ModelFormat;
  readonly sizeBytes?: number | undefined;
  readonly allowLargeFile?: boolean;
  readonly onLoadAnyway?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onBackToSummary?: (() => void) | undefined;
  readonly onOpenDefault?: (() => void) | undefined;
}

export default function ModelViewer(props: ModelViewerProps) {
  const [attempt, setAttempt] = useState(0);
  const handleRetry = props.onRetry ?? (() => setAttempt((value) => value + 1));
  return (
    <ModelViewerStage
      key={`${attempt}:${props.src}:${props.format ?? "glb"}:${props.sizeBytes ?? ""}:${props.allowLargeFile === true}`}
      {...props}
      retry={attempt > 0}
      onRetry={handleRetry}
    />
  );
}

function ModelViewerStage(
  props: ModelViewerProps & {
    readonly retry: boolean;
    readonly onRetry: () => void;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const readMessages = useEffectEvent(() => messages);
  const locale = useFormattingLocale();
  const resolvedTheme = useRenderedAppearance();
  const readTheme = useEffectEvent(() => resolvedTheme);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewerRef = useRef<GlbViewer | null>(null);

  const [stats, setStats] = useState<GlbModelStats | null>(null);
  const [failure, setFailure] = useState<{
    readonly message: string;
    readonly retryable: boolean;
  } | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [contextLost, setContextLost] = useState(false);
  const [wireframe, setWireframe] = useState(false);
  const [gridVisible, setGridVisible] = useState(false);
  const [selectedAnimation, setSelectedAnimation] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [dragging, setDragging] = useState(false);

  const knownTooLarge =
    props.allowLargeFile !== true &&
    props.sizeBytes !== undefined &&
    props.sizeBytes > MODEL_PREVIEW_MAX_BYTES;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the WebGL viewer, resize/visibility observers, and bounded GLB download for this preview instance.
  useEffect(() => {
    if (knownTooLarge) return;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    const ownerDocument = canvas.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    const controller = new AbortController();

    let disposed = false;
    let documentVisible = ownerDocument.visibilityState !== "hidden";
    let stageVisible = true;
    let resizeObserver: ResizeObserver | null = null;
    let intersectionObserver: IntersectionObserver | null = null;
    let viewer: GlbViewer | null = null;

    const handleVisibilityChange = () => {
      documentVisible = ownerDocument.visibilityState !== "hidden";
      viewer?.setVisibility(documentVisible && stageVisible);
    };

    const teardown = () => {
      if (disposed) return;
      disposed = true;
      resizeObserver?.disconnect();
      resizeObserver = null;
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      ownerDocument.removeEventListener("visibilitychange", handleVisibilityChange);
      viewer?.dispose();
      viewer = null;
      viewerRef.current = null;
    };

    const parse = PARSERS[props.format ?? "glb"];
    viewer = tryCreateModelViewer({
      canvas,
      theme: readTheme(),
      ...(parse ? { parse } : {}),
      onContextLost: () => {
        if (!controller.signal.aborted) setContextLost(true);
      },
      onContextRestored: () => {
        if (!controller.signal.aborted) setContextLost(false);
      },
    });
    if (!viewer) {
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        setFailure({
          message: previewFailureText(
            { code: "model-webgl-unavailable", message: "model-webgl-unavailable" },
            readMessages(),
          ),
          retryable: true,
        });
      });
      return () => {
        controller.abort();
      };
    }

    viewerRef.current = viewer;
    viewer.setTheme(readTheme());

    const resize = () => {
      const rect = stage.getBoundingClientRect();
      viewer?.resize(rect.width, rect.height, ownerWindow?.devicePixelRatio || 1);
    };
    resize();
    const ResizeObserverCtor = ownerWindow?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof ResizeObserverCtor === "function") {
      resizeObserver = new ResizeObserverCtor(resize);
      resizeObserver.observe(stage);
    }

    ownerDocument.addEventListener("visibilitychange", handleVisibilityChange);
    const IntersectionObserverCtor =
      ownerWindow?.IntersectionObserver ?? globalThis.IntersectionObserver;
    if (typeof IntersectionObserverCtor === "function") {
      intersectionObserver = new IntersectionObserverCtor((entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        stageVisible = entry.isIntersecting;
        viewer?.setVisibility(documentVisible && stageVisible);
      });
      intersectionObserver.observe(stage);
    }
    viewer.setVisibility(documentVisible && stageVisible);

    const activeViewer = viewer;
    void readBoundedDocument(
      props.src,
      controller.signal,
      props.allowLargeFile ? Infinity : MODEL_PREVIEW_MAX_BYTES,
      { sizeBytes: props.sizeBytes, cache: props.retry ? "reload" : "default" },
    )
      .then((bytes) => activeViewer.load(bytes, controller.signal))
      .then((loadedStats) => {
        if (controller.signal.aborted) return;
        resize();
        setStats(loadedStats);
        setSelectedAnimation(loadedStats.animations.length > 0 ? 0 : null);
        setPlaying(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        teardown();
        setDownloadTooLarge(previewDownloadFailure(cause));
        setFailure(resolveModelFailure(cause, readMessages()));
      });

    return () => {
      controller.abort();
      teardown();
    };
  }, [knownTooLarge, props.src, props.format, props.sizeBytes, props.allowLargeFile, props.retry]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Push theme appearance changes into the imperative WebGL viewer.
  useEffect(() => {
    viewerRef.current?.setTheme(resolvedTheme);
  }, [resolvedTheme]);

  const failureExtraActions =
    props.onBackToSummary || props.onOpenDefault ? (
      <>
        {props.onBackToSummary ? (
          <Button type="button" size="xs" variant="outline" onClick={props.onBackToSummary}>
            <CornerUpLeftIcon />
            <T>Back to summary</T>
          </Button>
        ) : null}
        {props.onOpenDefault ? (
          <Button type="button" size="xs" variant="outline" onClick={props.onOpenDefault}>
            <MoveUpRightIcon />
            {gt({ context: "verb, opens a file" })`Open`}
          </Button>
        ) : null}
      </>
    ) : null;

  if (knownTooLarge) {
    return (
      <FileSurfaceFailure
        message={previewFailureText(
          { code: "document-too-large", message: "document-too-large" },
          messages,
        )}
        downloadSize={{ src: props.src, sizeBytes: props.sizeBytes }}
        onLoadAnyway={props.onLoadAnyway}
        actions={failureExtraActions}
      />
    );
  }

  if (failure && downloadTooLarge) {
    return (
      <FileSurfaceFailure
        message={failure.message}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge.sizeBytes ?? props.sizeBytes }}
        onLoadAnyway={props.allowLargeFile ? undefined : props.onLoadAnyway}
        actions={failureExtraActions}
      />
    );
  }

  if (failure) {
    return (
      <FileSurfaceFailure
        message={failure.message}
        onRetry={failure.retryable ? props.onRetry : undefined}
        actions={failureExtraActions}
      />
    );
  }

  const hasAnimations = (stats?.animations.length ?? 0) > 0;
  const isSkeletonOnly = stats?.skeletonOnly === true;
  const numberFormat = new Intl.NumberFormat(locale);
  const restPoseLabel = gt({
    context: "option, disables 3D model animation to show its rest pose",
  })`Rest pose`;

  const animationLabel = (clip: GlbModelStats["animations"][number]) => {
    const rawName = clip.name.trim();
    if (rawName === "" || rawName === `animation_${clip.index}`) {
      return gt`Animation ${{ number: String(clip.index + 1) }}`;
    }
    return rawName;
  };

  const notice =
    props.format === "blend" ? (
      <T>Approximate preview · modifiers and shaders may differ from Blender</T>
    ) : stats?.skeletonOnly ? (
      <T>Skeleton only · this file has no meshes</T>
    ) : stats?.missingTextures ? (
      <T>Some textures are missing · only textures embedded in the file are shown</T>
    ) : null;

  const selectedClip =
    stats && selectedAnimation !== null ? stats.animations[selectedAnimation] : undefined;
  const selectedAnimationLabel = selectedClip ? animationLabel(selectedClip) : restPoseLabel;

  const resetCamera = () => {
    viewerRef.current?.resetCamera();
  };

  const toggleWireframe = () => {
    const next = !wireframe;
    setWireframe(next);
    viewerRef.current?.setWireframe(next);
  };

  const toggleGrid = () => {
    const next = !gridVisible;
    setGridVisible(next);
    viewerRef.current?.setGridVisible(next);
  };

  const togglePlaying = () => {
    if (!stats || stats.animations.length === 0) return;
    if (playing) {
      setPlaying(false);
      viewerRef.current?.setPlaying(false);
      return;
    }
    if (selectedAnimation === null) {
      setSelectedAnimation(0);
      viewerRef.current?.setAnimation(0);
    }
    setPlaying(true);
    viewerRef.current?.setPlaying(true);
  };

  const selectAnimation = (value: string | null) => {
    if (value === null) return;
    if (value === "none") {
      setSelectedAnimation(null);
      setPlaying(false);
      viewerRef.current?.setAnimation(null);
      viewerRef.current?.setPlaying(false);
      return;
    }
    const index = Number(value);
    if (!Number.isInteger(index)) return;
    setSelectedAnimation(index);
    viewerRef.current?.setAnimation(index);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      !stats ||
      contextLost
    ) {
      return;
    }
    if (!isElementOfAnyWindow(event.target) || !event.currentTarget.contains(event.target)) {
      return;
    }
    const onCanvas = event.target === canvasRef.current;
    const onTextOrPicker =
      !onCanvas &&
      event.target.closest(
        "input, textarea, select, [role='combobox'], [role='listbox'], [role='option']",
      ) !== null;
    if (onTextOrPicker) return;

    const key = event.key.toLowerCase();
    if (key === "r") {
      event.preventDefault();
      resetCamera();
    } else if (key === "w") {
      if (isSkeletonOnly) return;
      event.preventDefault();
      toggleWireframe();
    } else if (key === "g") {
      event.preventDefault();
      toggleGrid();
    } else if (event.key === " " || event.code === "Space") {
      if (!hasAnimations) return;
      if (!onCanvas && event.target.closest("button, [role='button']") !== null) return;
      event.preventDefault();
      togglePlaying();
    }
  };

  const meshCountText = stats
    ? gt`${plural(
        { count: stats.meshCount },
        {
          one: part`${{ formatted: numberFormat.format(stats.meshCount) }} mesh`,
          other: part`${{ formatted: numberFormat.format(stats.meshCount) }} meshes`,
        },
      )}`
    : "";
  const triangleCountText = stats
    ? gt`${plural(
        { count: stats.triangleCount },
        {
          one: part`${{ formatted: numberFormat.format(stats.triangleCount) }} triangle`,
          other: part`${{ formatted: numberFormat.format(stats.triangleCount) }} triangles`,
        },
      )}`
    : "";
  const boneCountText = stats
    ? gt`${plural(
        { count: stats.boneCount },
        {
          one: part`${{ formatted: numberFormat.format(stats.boneCount) }} bone`,
          other: part`${{ formatted: numberFormat.format(stats.boneCount) }} bones`,
        },
      )}`
    : "";

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onKeyDown={handleKeyDown}
    >
      <div
        ref={stageRef}
        className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden bg-radial from-foreground/[0.08] via-background to-background"
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          data-workspace-focus-default
          aria-label={gt`3D model preview: ${{ name: props.name }}`}
          aria-keyshortcuts={
            isSkeletonOnly
              ? hasAnimations
                ? "R G Space"
                : "R G"
              : hasAnimations
                ? "R W G Space"
                : "R W G"
          }
          className={cn(
            "relative z-0 block size-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            dragging ? "cursor-grabbing" : "cursor-grab",
          )}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            setDragging(true);
            event.currentTarget.focus({ preventScroll: true });
          }}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          onLostPointerCapture={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          onDoubleClick={stats && !contextLost ? resetCamera : undefined}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 bg-radial from-transparent via-transparent to-foreground/[0.04] dark:to-black/25"
        />
        {stats && !contextLost ? (
          <div className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-start justify-between gap-2 text-xs transform-gpu">
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              {props.onBackToSummary ? (
                <div className="pointer-events-auto flex items-center rounded-lg border border-border bg-popover/95 p-1 shadow-sm">
                  <Button type="button" size="xs" variant="ghost" onClick={props.onBackToSummary}>
                    <CornerUpLeftIcon />
                    {gt({ context: "button, returns from 3D preview to blend summary" })`Summary`}
                  </Button>
                </div>
              ) : null}
              {hasAnimations ? (
                <div className="pointer-events-auto flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 shadow-sm">
                  <FileSurfaceAction
                    label={playing ? gt`Pause animation` : gt`Play animation`}
                    onPress={togglePlaying}
                  >
                    {playing ? (
                      <PauseIcon className="size-3.5" />
                    ) : (
                      <PlayIcon className="size-3.5" />
                    )}
                  </FileSurfaceAction>
                  {stats.animations.length > 1 ? (
                    <div className="min-w-0 max-w-48 flex-1 sm:flex-initial">
                      <Select
                        value={selectedAnimation === null ? "none" : String(selectedAnimation)}
                        onValueChange={selectAnimation}
                      >
                        <SelectTrigger
                          aria-label={gt({ context: "noun, 3D animation clip picker" })`Animation`}
                          size="xs"
                        >
                          <SelectValue>{selectedAnimationLabel}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {stats.animations.map((clip) => {
                            const label = animationLabel(clip);
                            return (
                              <SelectItem key={clip.index} value={String(clip.index)} label={label}>
                                {label}
                              </SelectItem>
                            );
                          })}
                          <SelectItem value="none" label={restPoseLabel}>
                            {restPoseLabel}
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="pointer-events-auto ml-auto flex items-center gap-0.5 rounded-lg border border-border bg-popover/95 p-1 shadow-sm">
              {!isSkeletonOnly ? (
                <FileSurfaceAction
                  label={gt({ context: "button, toggles 3D wireframe display" })`Wireframe`}
                  pressed={wireframe}
                  onPress={toggleWireframe}
                >
                  <BoxIcon className="size-3.5" />
                </FileSurfaceAction>
              ) : null}
              <FileSurfaceAction
                label={gt({ context: "button, toggles 3D viewport floor grid" })`Floor grid`}
                pressed={gridVisible}
                onPress={toggleGrid}
              >
                <Grid3x3Icon className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction
                label={gt({ context: "button, resets the 3D camera position" })`Reset view`}
                onPress={resetCamera}
              >
                <RotateCcwIcon className="size-3.5" />
              </FileSurfaceAction>
            </div>
          </div>
        ) : null}
        {!stats && !contextLost ? (
          <div className="absolute inset-0 flex bg-background/80">
            <FileSurfaceLoading />
          </div>
        ) : null}
        {contextLost ? (
          <div className="absolute inset-0 flex bg-background">
            <FileSurfaceFailure
              message={previewFailureText(
                { code: "model-context-lost", message: "model-context-lost" },
                messages,
              )}
              onRetry={props.onRetry}
              actions={failureExtraActions}
            />
          </div>
        ) : null}
      </div>

      {stats && !contextLost ? (
        <div className="@container flex shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-background px-3 py-1.5 text-2xs text-muted-foreground tabular-nums">
          <span className="shrink-0">
            {stats.skeletonOnly ? (
              boneCountText
            ) : (
              <>
                {meshCountText} · {triangleCountText}
              </>
            )}
          </span>
          {notice ? (
            <span className="min-w-0 truncate text-right select-none @[36rem]:text-center">
              {notice}
            </span>
          ) : null}
          <span
            className={cn(
              "hidden shrink-0 select-none",
              notice ? "@[36rem]:inline" : "@[20rem]:inline",
            )}
          >
            <T>Drag to orbit · Scroll to zoom</T>
          </span>
        </div>
      ) : null}
    </div>
  );
}
