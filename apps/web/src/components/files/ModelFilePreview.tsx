import { lazy, Suspense, useState } from "react";

import { FileSurfaceLoading } from "./fileSurfaceChrome";

const ModelViewer = lazy(() => import("./ModelViewer"));

export function ModelFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly sizeBytes?: number;
  readonly onRetry?: () => void;
}) {
  const [loadAnywaySrc, setLoadAnywaySrc] = useState<string | null>(null);
  const allowLargeFile = loadAnywaySrc === props.src;
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <ModelViewer
        key={JSON.stringify([props.src, props.sizeBytes, allowLargeFile])}
        {...props}
        allowLargeFile={allowLargeFile}
        onLoadAnyway={() => setLoadAnywaySrc(props.src)}
      />
    </Suspense>
  );
}
