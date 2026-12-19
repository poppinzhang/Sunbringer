import {
  BLEND_MAX_EXPANDED_BYTES,
  detectBlendCompression,
  parseBlendPrefix,
} from "@t3tools/shared/blendPreview";
import * as Schema from "effect/Schema";
import { Box3, LoadingManager, Vector3 } from "three";

import { disposeModelResources, type ParsedModel } from "./glbViewer.ts";

const GZIP_INPUT_CHUNK_BYTES = 64 * 1024;
const BLEND_MAX_TEXTURE_SIZE = 1024;

const codes = [
  "blend-invalid",
  "blend-too-large-expanded",
  "blend-empty",
  "blend-parse-failed",
] as const;

export type BlendLoadErrorCode = (typeof codes)[number];

export class BlendLoadError extends Schema.TaggedError<BlendLoadError>()("BlendLoadError", {
  code: Schema.Literals(codes),
  cause: Schema.optional(Schema.Unknown),
}) {
  override get message() {
    return this.code;
  }
}

export const isBlendLoadError = Schema.is(BlendLoadError);

function toStandaloneArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function isZstdLimitError(cause: unknown): boolean {
  return (
    cause !== null &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "ZSTD_OUTPUT_LIMIT"
  );
}

async function decompressGzipBounded(
  input: Uint8Array,
  maxExpandedBytes: number,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== "function") {
    throw new BlendLoadError({ code: "blend-parse-failed" });
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  let writeFailed = false;
  const pump = (async () => {
    try {
      for (let offset = 0; offset < input.byteLength; offset += GZIP_INPUT_CHUNK_BYTES) {
        if (signal.aborted || writeFailed) break;
        const end = Math.min(offset + GZIP_INPUT_CHUNK_BYTES, input.byteLength);
        const chunk = new Uint8Array(end - offset);
        chunk.set(input.subarray(offset, end));
        await writer.write(chunk);
      }
      if (!signal.aborted && !writeFailed) {
        await writer.close();
      }
    } catch {
      // Reader surfaces stream or abort errors.
    }
  })();

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxExpandedBytes) {
        writeFailed = true;
        throw new BlendLoadError({ code: "blend-too-large-expanded" });
      }
      chunks.push(value);
    }
  } catch (cause) {
    writeFailed = true;
    await reader.cancel().catch(() => undefined);
    await writer.abort(cause).catch(() => undefined);
    await pump;
    signal.throwIfAborted();
    if (isBlendLoadError(cause)) throw cause;
    throw new BlendLoadError({ code: "blend-invalid", cause });
  } finally {
    await pump;
  }

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

function validateUncompressedBlendHeader(bytes: ArrayBuffer): void {
  const parsed = parseBlendPrefix(new Uint8Array(bytes));
  const header = parsed.status === "invalid" ? null : parsed.header;
  if (header === null) {
    throw new BlendLoadError({ code: "blend-invalid" });
  }
  if (header.endianness === "big") {
    throw new BlendLoadError({ code: "blend-parse-failed" });
  }
}

export async function parseBlendModel(
  bytes: ArrayBuffer,
  signal: AbortSignal,
  options?: { readonly maxExpandedBytes?: number },
): Promise<ParsedModel> {
  signal.throwIfAborted();
  const maxExpandedBytes = options?.maxExpandedBytes ?? BLEND_MAX_EXPANDED_BYTES;
  const input = new Uint8Array(bytes);
  const compression = detectBlendCompression(input);
  if (compression === null) {
    throw new BlendLoadError({ code: "blend-invalid" });
  }

  let uncompressed: ArrayBuffer;
  let importer: typeof import("@threepipe/plugin-blend-importer/three") | undefined;

  if (compression === "none") {
    if (bytes.byteLength > maxExpandedBytes) {
      throw new BlendLoadError({ code: "blend-too-large-expanded" });
    }
    validateUncompressedBlendHeader(bytes);
    uncompressed = bytes;
  } else if (compression === "gzip") {
    uncompressed = await decompressGzipBounded(input, maxExpandedBytes, signal);
    signal.throwIfAborted();
    validateUncompressedBlendHeader(uncompressed);
  } else {
    importer = await import("@threepipe/plugin-blend-importer/three");
    signal.throwIfAborted();
    let expanded: Uint8Array;
    try {
      expanded = importer.decompressZstdBounded(input, maxExpandedBytes);
    } catch (cause) {
      if (isZstdLimitError(cause)) {
        throw new BlendLoadError({ code: "blend-too-large-expanded", cause });
      }
      throw new BlendLoadError({ code: "blend-invalid", cause });
    }
    uncompressed = toStandaloneArrayBuffer(expanded);
    validateUncompressedBlendHeader(uncompressed);
  }

  importer ??= await import("@threepipe/plugin-blend-importer/three");
  signal.throwIfAborted();

  const manager = new LoadingManager().setURLModifier(() => {
    throw new Error("External resources are disabled");
  });
  const loader = new importer.BlendLoader(manager);
  // Keep packed image decoding enabled while blocking every external file texture request.
  loader.setTextureLoader(() => null);
  loader.maxTextureSize = BLEND_MAX_TEXTURE_SIZE;

  let scene: ParsedModel["scene"];
  try {
    const result = await loader.parseAsync(uncompressed, "");
    scene = result.scene;
  } catch (cause) {
    signal.throwIfAborted();
    if (isBlendLoadError(cause)) throw cause;
    throw new BlendLoadError({ code: "blend-parse-failed", cause });
  }

  if (signal.aborted) {
    disposeModelResources(scene);
    signal.throwIfAborted();
  }

  // BlendLoader already converts Blender Z-up coordinates into Three.js Y-up.
  const bounds = new Box3().setFromObject(scene);
  const size = bounds.getSize(new Vector3());
  const radius = size.length() / 2;
  if (radius <= 0 || !Number.isFinite(radius)) {
    disposeModelResources(scene);
    throw new BlendLoadError({ code: "blend-empty" });
  }

  return { scene, scenes: [scene], animations: [] };
}
