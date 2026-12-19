import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import { openMediaFile } from "./MediaFile.ts";
import {
  BlendSummaryError,
  encodeRgbaPng,
  makeBlendSummaryPermits,
  readBlendSummary,
} from "./blendSummary.ts";

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function legacyBlock(code: string, payload: Uint8Array): Uint8Array {
  const block = new Uint8Array(24 + payload.byteLength);
  block.set(ascii(code.slice(0, 4).padEnd(4, "\0")), 0);
  const view = new DataView(block.buffer);
  view.setInt32(4, payload.byteLength, true);
  view.setInt32(20, 1, true);
  block.set(payload, 24);
  return block;
}

function largeBlock(code: string, payload: Uint8Array): Uint8Array {
  const block = new Uint8Array(32 + payload.byteLength);
  block.set(ascii(code.slice(0, 4).padEnd(4, "\0")), 0);
  const view = new DataView(block.buffer);
  view.setBigInt64(16, BigInt(payload.byteLength), true);
  view.setBigInt64(24, 1n, true);
  block.set(payload, 32);
  return block;
}

function rendPayload(
  name: string,
  startFrame: number,
  endFrame: number,
  nameBytes = 64,
): Uint8Array {
  const payload = new Uint8Array(8 + nameBytes);
  const view = new DataView(payload.buffer);
  view.setInt32(0, startFrame, true);
  view.setInt32(4, endFrame, true);
  payload.set(new TextEncoder().encode(name), 8);
  return payload;
}

function testPayload(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const payload = new Uint8Array(8 + pixels.byteLength);
  const view = new DataView(payload.buffer);
  view.setInt32(0, width, true);
  view.setInt32(4, height, true);
  payload.set(pixels, 8);
  return payload;
}

function sampleBlendBytes(options?: {
  readonly includeThumbnail?: boolean;
  readonly blender5?: boolean;
  readonly trailingBytes?: number;
}): Uint8Array {
  const pixels = new Uint8Array([
    // Bottom row: red, green
    255, 0, 0, 255, 0, 255, 0, 255,
    // Top row: blue, white
    0, 0, 255, 255, 255, 255, 255, 255,
  ]);
  const block = options?.blender5 ? largeBlock : legacyBlock;
  const header = options?.blender5 ? ascii("BLENDER17-01v0500") : ascii("BLENDER-v403");
  const parts: Uint8Array[] = [
    header,
    block("REND", rendPayload("Scene", 1, 250, options?.blender5 ? 256 : 64)),
  ];
  if (options?.includeThumbnail !== false) {
    parts.push(block("TEST", testPayload(2, 2, pixels)));
  }
  parts.push(block("GLOB", new Uint8Array(options?.trailingBytes ?? 64)));
  return concatBytes(...parts);
}

function decodePngMeta(png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const idatLength = view.getUint32(33, false);
  expect(new TextDecoder().decode(png.subarray(37, 41))).toBe("IDAT");
  const inflated = NodeZlib.inflateSync(png.subarray(41, 41 + idatLength));
  const iendOffset = 41 + idatLength + 4;
  expect(new TextDecoder().decode(png.subarray(iendOffset + 4, iendOffset + 8))).toBe("IEND");
  return { width, height, inflated: new Uint8Array(inflated) };
}

describe("blendSummary", () => {
  it("encodes valid top-down RGBA PNG bytes", () => {
    const png = encodeRgbaPng(new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]), 2, 1);
    const meta = decodePngMeta(png);
    expect(meta.width).toBe(2);
    expect(meta.height).toBe(1);
    expect(Array.from(meta.inflated)).toEqual([0, 10, 20, 30, 255, 40, 50, 60, 255]);
  });

  it.effect("reads uncompressed, gzip, zstd, skippable-zstd, and Blender 5.x summaries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-summary-" });
      const permits = yield* makeBlendSummaryPermits();

      const rawBytes = sampleBlendBytes({ trailingBytes: 64 * 1024 });
      const gzipBytes = new Uint8Array(NodeZlib.gzipSync(rawBytes));
      const zstdBytes = new Uint8Array(NodeZlib.zstdCompressSync(rawBytes));
      const skippableFrame = new Uint8Array([
        0x50, 0x2a, 0x4d, 0x18, 0x04, 0x00, 0x00, 0x00, 1, 2, 3, 4,
      ]);
      const skippableZstdBytes = concatBytes(skippableFrame, zstdBytes);
      const blender5Bytes = new Uint8Array(
        NodeZlib.zstdCompressSync(sampleBlendBytes({ blender5: true })),
      );
      const noThumbBytes = sampleBlendBytes({ includeThumbnail: false });

      const cases = [
        ["raw.blend", rawBytes, "none", "4.3", true],
        ["gzip.blend", gzipBytes, "gzip", "4.3", true],
        ["zstd.blend", zstdBytes, "zstd", "4.3", true],
        ["skippable.blend", skippableZstdBytes, "zstd", "4.3", true],
        ["b5.blend", blender5Bytes, "zstd", "5.0", true],
        ["nothumb.blend", noThumbBytes, "none", "4.3", false],
      ] as const;

      for (const [name, bytes, compression, version, hasThumb] of cases) {
        const filePath = path.join(dir, name);
        yield* fs.writeFile(filePath, bytes);
        const summary = yield* readBlendSummary({ filePath, permits });
        expect(summary.compression).toBe(compression);
        expect(summary.blenderVersion).toBe(version);
        expect(summary.pointerSize).toBe(8);
        expect(summary.endianness).toBe("little");
        expect(summary.sizeBytes).toBe(bytes.byteLength);
        expect(summary.scenes).toEqual([{ name: "Scene", startFrame: 1, endFrame: 250 }]);
        if (hasThumb) {
          expect(summary.thumbnail).not.toBeNull();
          const png = Buffer.from(summary.thumbnail!.pngBase64, "base64");
          const meta = decodePngMeta(png);
          expect(meta.width).toBe(2);
          expect(meta.height).toBe(2);
          // Bottom-up input flipped to top-down PNG scanlines (filter byte 0 per row).
          expect(Array.from(meta.inflated)).toEqual([
            0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 255, 0, 0, 255, 0, 255, 0, 255,
          ]);
        } else {
          expect(summary.thumbnail).toBeNull();
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads from an already-opened OpenMediaFile without closing its handle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-openfd-" });
        const filePath = path.join(dir, "open.blend");
        yield* fs.writeFile(filePath, sampleBlendBytes());
        const canonical = yield* fs.realPath(filePath);
        const openFile = yield* openMediaFile(canonical);
        if (!openFile) throw new Error("Expected open media file");

        const summary = yield* readBlendSummary({ filePath: canonical, file: openFile });
        expect(summary.blenderVersion).toBe("4.3");
        // Handle remains open and readable by its owner scope.
        const statAfter = yield* Effect.promise(() => openFile.handle.stat());
        expect(statAfter.size).toBe(summary.sizeBytes);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects invalid non-.blend files with BlendSummaryError(invalid)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-invalid-" });
      const filePath = path.join(dir, "fake.blend");
      yield* fs.writeFileString(filePath, "not a blender file");

      const error = yield* readBlendSummary({ filePath }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(BlendSummaryError);
      expect(error.reason).toBe("invalid");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects prematurely truncated corrupt gzip files as invalid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-trunc-gzip-" });
      const filePath = path.join(dir, "truncated.blend");
      const pixels = new Uint8Array(64 * 64 * 4);
      let seed = 0x9e3779b9;
      for (let i = 0; i < pixels.byteLength; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels[i] = (seed >>> 24) & 0xff;
      }
      const raw = concatBytes(
        ascii("BLENDER-v403"),
        legacyBlock("REND", rendPayload("Scene", 1, 250)),
        legacyBlock("TEST", testPayload(64, 64, pixels)),
      );
      const fullGzip = new Uint8Array(NodeZlib.gzipSync(raw));
      // Truncate mid-TEST block (well below MAX_COMPRESSED_INPUT_BYTES) so gunzip hits premature EOF.
      yield* fs.writeFile(filePath, fullGzip.subarray(0, 120));

      const error = yield* readBlendSummary({ filePath }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(BlendSummaryError);
      expect(error.reason).toBe("invalid");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("maps zstd window-limit errors to read-failed rather than invalid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-bigwin-" });
      const filePath = path.join(dir, "bigwin.blend");
      const raw = concatBytes(
        sampleBlendBytes({ includeThumbnail: false }),
        new Uint8Array(16 * 1024 * 1024),
      );
      const zstdBigWindow = new Uint8Array(
        NodeZlib.zstdCompressSync(raw, {
          params: { [NodeZlib.constants.ZSTD_c_windowLog]: 24 },
        }),
      );
      yield* fs.writeFile(filePath, zstdBigWindow);

      const error = yield* readBlendSummary({ filePath }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(BlendSummaryError);
      expect(error.reason).toBe("read-failed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a 256x256 incompressible thumbnail within the 384 KiB input cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-blend-256-" });
      const filePath = path.join(dir, "thumb256.blend");
      const pixels = new Uint8Array(256 * 256 * 4);
      let seed = 0x12345678;
      for (let i = 0; i < pixels.byteLength; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels[i] = (seed >>> 24) & 0xff;
      }
      const raw = concatBytes(
        ascii("BLENDER-v403"),
        legacyBlock("REND", rendPayload("Scene", 1, 100)),
        legacyBlock("TEST", testPayload(256, 256, pixels)),
        legacyBlock("GLOB", new Uint8Array(64)),
      );
      const zstdBytes = new Uint8Array(NodeZlib.zstdCompressSync(raw));
      yield* fs.writeFile(filePath, zstdBytes);

      const summary = yield* readBlendSummary({ filePath });
      expect(summary.thumbnail?.width).toBe(256);
      expect(summary.thumbnail?.height).toBe(256);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
