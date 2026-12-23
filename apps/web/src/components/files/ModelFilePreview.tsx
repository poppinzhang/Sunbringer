import { isFbxPreviewFile, isWorkspaceBlendPreviewPath } from "@t3tools/shared/filePreview";
import { lazy, Suspense, useState } from "react";

import type { BlendPreviewStage } from "./BlendFilePreview";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

const ModelViewer = lazy(() => import("./ModelViewer"));
const BlendFilePreview = lazy(() => import("./BlendFilePreview"));

export function ModelFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly sizeBytes?: number;
  readonly blendStage?: BlendPreviewStage | undefined;
  readonly onBlendStageChange?: ((stage: BlendPreviewStage) => void) | undefined;
  readonly onRetry?: () => void;
  readonly onOpenDefault?: (() => void) | undefined;
  readonly onReveal?: (() => void) | undefined;
  readonly revealLabel?: string | undefined;
}) {
  const [loadAnywaySrc, setLoadAnywaySrc] = useState<string | null>(null);
  const isBlend =
    isWorkspaceBlendPreviewPath(props.name) ||
    props.mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "application/x-blender";

  if (isBlend) {
    return (
      <Suspense fallback={<FileSurfaceLoading />}>
        <BlendFilePreview
          key={JSON.stringify([props.src, props.sizeBytes])}
          src={props.src}
          name={props.name}
          sizeBytes={props.sizeBytes}
          stage={props.blendStage}
          onStageChange={props.onBlendStageChange}
          onRetry={props.onRetry}
          onOpenDefault={props.onOpenDefault}
          onReveal={props.onReveal}
          revealLabel={props.revealLabel}
        />
      </Suspense>
    );
  }

  const allowLargeFile = loadAnywaySrc === props.src;
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <ModelViewer
        key={JSON.stringify([props.src, props.sizeBytes, allowLargeFile])}
        src={props.src}
        name={props.name}
        format={isFbxPreviewFile(props) ? "fbx" : "glb"}
        sizeBytes={props.sizeBytes}
        allowLargeFile={allowLargeFile}
        onLoadAnyway={() => setLoadAnywaySrc(props.src)}
        onRetry={props.onRetry}
        onOpenDefault={props.onOpenDefault}
      />
    </Suspense>
  );
}
