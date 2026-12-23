import { isFbxLoadError, type FbxLoadErrorCode } from "./fbxHeader.ts";
import { loadFbx } from "./fbxLoader.ts";

export type FbxGuardMessage = "ready" | "parsed" | FbxLoadErrorCode;

const post = (message: FbxGuardMessage) => self.postMessage(message, { transfer: [] });

// FBXLoader reads the window size for a file's cameras.
Object.assign(self, { window: self });

self.addEventListener("message", (event: MessageEvent<ArrayBuffer>) => {
  void loadFbx(event.data).then(
    () => post("parsed"),
    (cause: unknown) => post(isFbxLoadError(cause) ? cause.code : "fbx-invalid"),
  );
});
post("ready");
