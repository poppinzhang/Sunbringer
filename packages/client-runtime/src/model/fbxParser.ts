import type { FbxGuardMessage } from "./fbxGuard.worker.ts";
import { FbxLoadError } from "./fbxHeader.ts";
import { GlbLoadError } from "./glbHeader.ts";
import type { ParsedModel } from "./glbViewer.ts";

export { FbxLoadError, isFbxLoadError, type FbxLoadErrorCode } from "./fbxHeader.ts";

// Valid files parse at 6 to 30 MB/s on a laptop, so this leaves a phone six times slower room. The
// page then blocks for as long as the parse took, so more room also means a longer freeze.
const GUARD_BASE_MS = 5_000;
const GUARD_MS_PER_BYTE = 1_000 / (1024 * 1024);

/**
 * Some malformed files never return from FBXLoader's synchronous parse. Parse once in a Worker,
 * which can be stopped, and let the page repeat only a parse that is known to finish.
 */
function checkParseFinishes(bytes: ArrayBuffer, signal: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const worker = new Worker(new URL("./fbxGuard.worker.ts", import.meta.url), { type: "module" });
  const abort = () => reject(signal.reason);
  worker.addEventListener("error", () => reject(new GlbLoadError({ code: "decoder-unavailable" })));
  worker.addEventListener("message", ({ data }: MessageEvent<FbxGuardMessage>) => {
    if (data === "ready") {
      // Downloading the Worker does not count against the parse.
      AbortSignal.timeout(GUARD_BASE_MS + bytes.byteLength * GUARD_MS_PER_BYTE).addEventListener(
        "abort",
        () => reject(new FbxLoadError({ code: "fbx-timeout" })),
      );
      worker.postMessage(bytes, []);
    } else if (data === "parsed") resolve();
    else reject(new FbxLoadError({ code: data }));
  });
  signal.addEventListener("abort", abort, { once: true });
  return promise.finally(() => {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  });
}

export async function parseFbxModel(bytes: ArrayBuffer, signal: AbortSignal): Promise<ParsedModel> {
  signal.throwIfAborted();
  await checkParseFinishes(bytes, signal);
  const { loadFbx } = await import("./fbxLoader.ts").catch((cause: unknown) => {
    throw new GlbLoadError({ code: "decoder-unavailable", cause });
  });
  return loadFbx(bytes, signal);
}
