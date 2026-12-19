// oxlint-disable effecttsgo/node-builtin-import -- Streaming zlib/zstd decompression with abortable backpressure operates directly on the validated FileHandle.
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import {
  detectBlendCompression,
  flipRgbaRowsVertically,
  parseBlendPrefix,
  type BlendCompression,
  type BlendPrefixParseResult,
  type BlendPreviewSummary,
} from "@t3tools/shared/blendPreview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  openMediaFile,
  realPathWithoutNativeResolver,
  statMediaFile,
  type OpenMediaFile,
} from "./MediaFile.ts";

const BLEND_SUMMARY_TIMEOUT = "5 seconds";
const BLEND_SUMMARY_CONCURRENCY = 4;
const READ_CHUNK_BYTES = 16 * 1024;
const MAX_COMPRESSED_INPUT_BYTES = 384 * 1024;
const MAX_DECOMPRESSED_OUTPUT_BYTES = 512 * 1024;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class BlendSummaryError extends Schema.TaggedError<BlendSummaryError>()(
  "BlendSummaryError",
  {
    reason: Schema.Literals(["invalid", "timeout", "read-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "invalid":
        return "The file is not a valid Blender (.blend) file.";
      case "timeout":
        return "Reading the Blender file summary timed out.";
      case "read-failed":
        return "Failed to read the Blender file summary.";
    }
  }
}

const isBlendSummaryError = Schema.is(BlendSummaryError);

export const makeBlendSummaryPermits = () => Semaphore.make(BLEND_SUMMARY_CONCURRENCY);

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crc = NodeZlib.crc32(chunk.subarray(4, 8 + data.byteLength)) >>> 0;
  view.setUint32(8 + data.byteLength, crc, false);
  return chunk;
}

export function encodeRgbaPng(rgbaTopDown: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const scanlines = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const destOffset = y * (1 + rowBytes);
    scanlines[destOffset] = 0;
    scanlines.set(rgbaTopDown.subarray(y * rowBytes, (y + 1) * rowBytes), destOffset + 1);
  }
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdr = pngChunk("IHDR", ihdrData);
  const idat = pngChunk("IDAT", NodeZlib.deflateSync(scanlines, { level: 1 }));
  const iend = pngChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(
    PNG_SIGNATURE.byteLength + ihdr.byteLength + idat.byteLength + iend.byteLength,
  );
  let offset = 0;
  for (const part of [PNG_SIGNATURE, ihdr, idat, iend]) {
    png.set(part, offset);
    offset += part.byteLength;
  }
  return png;
}

function isAbortError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const record = cause as { readonly code?: unknown; readonly name?: unknown };
  return record.code === "ABORT_ERR" || record.name === "AbortError";
}

function isZstdWindowLimitError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const record = cause as { readonly code?: unknown; readonly message?: unknown };
  const message = typeof record.message === "string" ? record.message : "";
  return (
    record.code === "ZSTD_error_frameParameter_windowTooLarge" ||
    /window size|too much memory|frame requires/i.test(message)
  );
}

async function readHandleChunk(
  handle: OpenMediaFile["handle"],
  buffer: Uint8Array,
  position: number,
  length: number,
) {
  try {
    return await handle.read(buffer, 0, length, position);
  } catch (cause) {
    throw new BlendSummaryError({ reason: "read-failed", cause });
  }
}

async function readUncompressedPrefix(
  file: OpenMediaFile,
  signal: AbortSignal,
): Promise<BlendPrefixParseResult> {
  const buffer = new Uint8Array(MAX_DECOMPRESSED_OUTPUT_BYTES);
  const scratch = new Uint8Array(READ_CHUNK_BYTES);
  let totalRead = 0;
  let lastParsed: BlendPrefixParseResult = { status: "need-more-data", header: null, scenes: [] };

  while (totalRead < MAX_DECOMPRESSED_OUTPUT_BYTES) {
    signal.throwIfAborted();
    const toRead = Math.min(READ_CHUNK_BYTES, MAX_DECOMPRESSED_OUTPUT_BYTES - totalRead);
    const { bytesRead } = await readHandleChunk(file.handle, scratch, totalRead, toRead);
    if (bytesRead === 0) break;
    buffer.set(scratch.subarray(0, bytesRead), totalRead);
    totalRead += bytesRead;
    lastParsed = parseBlendPrefix(buffer.subarray(0, totalRead));
    if (lastParsed.status === "complete" || lastParsed.status === "invalid") {
      return lastParsed;
    }
  }

  return lastParsed;
}

async function readCompressedPrefix(
  file: OpenMediaFile,
  compression: Exclude<BlendCompression, "none">,
  outerSignal: AbortSignal,
): Promise<BlendPrefixParseResult> {
  const abortController = new AbortController();
  const onOuterAbort = () => abortController.abort(outerSignal.reason);
  if (outerSignal.aborted) {
    throw outerSignal.reason ?? new DOMException("Aborted", "AbortError");
  }
  outerSignal.addEventListener("abort", onOuterAbort, { once: true });

  const decompressed = new Uint8Array(MAX_DECOMPRESSED_OUTPUT_BYTES);
  let decompressedLen = 0;
  let determined: BlendPrefixParseResult | null = null;
  let lastParsed: BlendPrefixParseResult = { status: "need-more-data", header: null, scenes: [] };
  let sourceReadError: unknown = null;
  let hitCompressedCap = false;

  let compressedOffset = 0;
  const source = new NodeStream.Readable({
    highWaterMark: READ_CHUNK_BYTES,
    read() {
      if (abortController.signal.aborted) {
        this.push(null);
        return;
      }
      if (compressedOffset >= MAX_COMPRESSED_INPUT_BYTES) {
        hitCompressedCap = true;
        this.push(null);
        return;
      }
      const toRead = Math.min(READ_CHUNK_BYTES, MAX_COMPRESSED_INPUT_BYTES - compressedOffset);
      const chunk = new Uint8Array(toRead);
      void readHandleChunk(file.handle, chunk, compressedOffset, toRead).then(
        ({ bytesRead }) => {
          if (abortController.signal.aborted) {
            this.push(null);
            return;
          }
          if (bytesRead === 0) {
            this.push(null);
            return;
          }
          compressedOffset += bytesRead;
          if (compressedOffset >= MAX_COMPRESSED_INPUT_BYTES) {
            hitCompressedCap = true;
          }
          this.push(chunk.subarray(0, bytesRead));
        },
        (cause: unknown) => {
          sourceReadError = cause;
          this.destroy(cause instanceof Error ? cause : new Error(String(cause)));
        },
      );
    },
  });

  const decompressor =
    compression === "gzip"
      ? NodeZlib.createGunzip({ chunkSize: READ_CHUNK_BYTES })
      : NodeZlib.createZstdDecompress({
          chunkSize: READ_CHUNK_BYTES,
          params: { [NodeZlib.constants.ZSTD_d_windowLogMax]: 23 },
        });

  const sink = new NodeStream.Writable({
    highWaterMark: READ_CHUNK_BYTES,
    write(chunk: Uint8Array, _encoding, callback) {
      if (determined !== null || abortController.signal.aborted) {
        callback();
        return;
      }
      const remaining = MAX_DECOMPRESSED_OUTPUT_BYTES - decompressedLen;
      const copyLen = Math.min(chunk.byteLength, remaining);
      if (copyLen > 0) {
        decompressed.set(chunk.subarray(0, copyLen), decompressedLen);
        decompressedLen += copyLen;
      }
      lastParsed = parseBlendPrefix(decompressed.subarray(0, decompressedLen));
      if (lastParsed.status === "complete" || lastParsed.status === "invalid") {
        determined = lastParsed;
        abortController.abort();
      } else if (decompressedLen >= MAX_DECOMPRESSED_OUTPUT_BYTES) {
        determined = lastParsed;
        abortController.abort();
      }
      callback();
    },
  });

  try {
    await NodeStreamPromises.pipeline(source, decompressor, sink, {
      signal: abortController.signal,
    });
  } catch (cause) {
    if (outerSignal.aborted) {
      throw cause;
    }
    if (sourceReadError !== null) {
      throw sourceReadError;
    }
    if (determined !== null && isAbortError(cause)) {
      return determined;
    }
    if (determined !== null) {
      return determined;
    }
    if (isZstdWindowLimitError(cause)) {
      throw new BlendSummaryError({ reason: "read-failed", cause });
    }
    // Truncating a large compressed file at the prefix cap causes an expected decoder EOF error
    // once enough prefix bytes were already parsed.
    if (hitCompressedCap && lastParsed.status === "need-more-data" && lastParsed.header !== null) {
      return lastParsed;
    }
    throw cause;
  } finally {
    outerSignal.removeEventListener("abort", onOuterAbort);
  }

  return determined ?? lastParsed;
}

async function readBlendPrefixFromOpenFile(
  file: OpenMediaFile,
  sizeBytes: number,
  signal: AbortSignal,
): Promise<BlendPreviewSummary | null> {
  const probe = new Uint8Array(16);
  const { bytesRead } = await readHandleChunk(file.handle, probe, 0, probe.byteLength);
  if (bytesRead === 0) return null;
  const compression = detectBlendCompression(probe.subarray(0, bytesRead));
  if (compression === null) return null;

  const parsed =
    compression === "none"
      ? await readUncompressedPrefix(file, signal)
      : await readCompressedPrefix(file, compression, signal);

  if (parsed.status === "invalid") return null;
  if (parsed.status === "need-more-data") {
    if (parsed.header === null) return null;
    return {
      blenderVersion: parsed.header.blenderVersion,
      pointerSize: parsed.header.pointerSize,
      endianness: parsed.header.endianness,
      compression,
      sizeBytes,
      scenes: parsed.scenes,
      thumbnail: null,
    };
  }

  let thumbnail: BlendPreviewSummary["thumbnail"] = null;
  if (parsed.thumbnail !== null) {
    const topDown = flipRgbaRowsVertically(
      parsed.thumbnail.rgbaBottomUp,
      parsed.thumbnail.width,
      parsed.thumbnail.height,
    );
    const pngBytes = encodeRgbaPng(topDown, parsed.thumbnail.width, parsed.thumbnail.height);
    thumbnail = {
      width: parsed.thumbnail.width,
      height: parsed.thumbnail.height,
      pngBase64: Buffer.from(pngBytes).toString("base64"),
    };
  }

  return {
    blenderVersion: parsed.header.blenderVersion,
    pointerSize: parsed.header.pointerSize,
    endianness: parsed.header.endianness,
    compression,
    sizeBytes,
    scenes: parsed.scenes,
    thumbnail,
  };
}

export const readBlendSummary = Effect.fn("BlendSummary.read")(function* (input: {
  readonly filePath: string;
  readonly file?: OpenMediaFile;
  readonly permits?: Semaphore.Semaphore;
}) {
  const work = Effect.scoped(
    Effect.gen(function* () {
      let openFile = input.file;
      if (!openFile) {
        const canonicalPath = yield* realPathWithoutNativeResolver(input.filePath);
        if (canonicalPath === null) {
          return yield* new BlendSummaryError({ reason: "read-failed" });
        }
        const opened = yield* openMediaFile(canonicalPath).pipe(
          Effect.mapError((cause) => new BlendSummaryError({ reason: "read-failed", cause })),
        );
        if (opened === null) {
          return yield* new BlendSummaryError({ reason: "read-failed" });
        }
        openFile = opened;
      }

      const info = yield* statMediaFile(input.filePath, openFile).pipe(
        Effect.mapError((cause) => new BlendSummaryError({ reason: "read-failed", cause })),
      );
      const sizeBytes = Number(info.size);
      const summary = yield* Effect.tryPromise({
        try: (signal) => readBlendPrefixFromOpenFile(openFile, sizeBytes, signal),
        catch: (cause) =>
          isBlendSummaryError(cause) ? cause : new BlendSummaryError({ reason: "invalid", cause }),
      });
      if (summary === null) {
        return yield* new BlendSummaryError({ reason: "invalid" });
      }
      return summary;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: BLEND_SUMMARY_TIMEOUT,
      orElse: () => Effect.fail(new BlendSummaryError({ reason: "timeout" })),
    }),
  );
  return input.permits ? yield* input.permits.withPermits(1)(work) : yield* work;
});
