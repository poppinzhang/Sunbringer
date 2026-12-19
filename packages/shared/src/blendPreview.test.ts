import { describe, expect, it } from "vite-plus/test";

import {
  blendPreviewSummaryUrl,
  detectBlendCompression,
  flipRgbaRowsVertically,
  parseBlendPrefix,
} from "./blendPreview.ts";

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

function legacyBlock(input: {
  readonly code: string;
  readonly payload: Uint8Array;
  readonly pointerSize: 4 | 8;
  readonly littleEndian: boolean;
}): Uint8Array {
  const headerSize = 16 + input.pointerSize;
  const block = new Uint8Array(headerSize + input.payload.byteLength);
  block.set(ascii(input.code.slice(0, 4).padEnd(4, "\0")), 0);
  const view = new DataView(block.buffer);
  view.setInt32(4, input.payload.byteLength, input.littleEndian);
  view.setInt32(8 + input.pointerSize, 0, input.littleEndian);
  view.setInt32(12 + input.pointerSize, 1, input.littleEndian);
  block.set(input.payload, headerSize);
  return block;
}

function largeBlock(input: {
  readonly code: string;
  readonly payload: Uint8Array;
  readonly littleEndian: boolean;
}): Uint8Array {
  const block = new Uint8Array(32 + input.payload.byteLength);
  block.set(ascii(input.code.slice(0, 4).padEnd(4, "\0")), 0);
  const view = new DataView(block.buffer);
  // LargeBHead8: code[4], sdnaIdx i32, oldPtr u64, len i64, count i64
  view.setInt32(4, 0, input.littleEndian);
  view.setBigUint64(8, 0x12345678n, input.littleEndian);
  view.setBigInt64(16, BigInt(input.payload.byteLength), input.littleEndian);
  view.setBigInt64(24, 1n, input.littleEndian);
  block.set(input.payload, 32);
  return block;
}

function rendPayload(
  name: string,
  startFrame: number,
  endFrame: number,
  nameFieldBytes: number,
  littleEndian: boolean,
): Uint8Array {
  const payload = new Uint8Array(8 + nameFieldBytes);
  const view = new DataView(payload.buffer);
  view.setInt32(0, startFrame, littleEndian);
  view.setInt32(4, endFrame, littleEndian);
  payload.set(new TextEncoder().encode(name), 8);
  return payload;
}

function testPayload(
  width: number,
  height: number,
  pixels: Uint8Array,
  littleEndian: boolean,
): Uint8Array {
  const payload = new Uint8Array(8 + pixels.byteLength);
  const view = new DataView(payload.buffer);
  view.setInt32(0, width, littleEndian);
  view.setInt32(4, height, littleEndian);
  payload.set(pixels, 8);
  return payload;
}

describe("detectBlendCompression", () => {
  it("detects raw, gzip, standard zstd, and skippable-frame zstd headers", () => {
    expect(detectBlendCompression(ascii("BLENDER-v403"))).toBe("none");
    expect(detectBlendCompression(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]))).toBe("gzip");
    expect(detectBlendCompression(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00]))).toBe("zstd");
    expect(detectBlendCompression(new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 0x00]))).toBe("zstd");
    expect(detectBlendCompression(new Uint8Array([0x5f, 0x2a, 0x4d, 0x18, 0x00]))).toBe("zstd");
    expect(detectBlendCompression(new Uint8Array([0x46, 0x54, 0x6c, 0x67]))).toBeNull();
    expect(detectBlendCompression(ascii("BLEND"))).toBeNull();
  });
});

describe("parseBlendPrefix", () => {
  it("parses a legacy 64-bit little-endian file with REND scenes and TEST thumbnail", () => {
    const pixels = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
    ]);
    const blend = concatBytes(
      ascii("BLENDER-v403"),
      legacyBlock({
        code: "REND",
        payload: rendPayload("Main Scene", 1, 250, 64, true),
        pointerSize: 8,
        littleEndian: true,
      }),
      legacyBlock({
        code: "TEST",
        payload: testPayload(2, 2, pixels, true),
        pointerSize: 8,
        littleEndian: true,
      }),
      legacyBlock({
        code: "GLOB",
        payload: new Uint8Array(16),
        pointerSize: 8,
        littleEndian: true,
      }),
    );

    const parsed = parseBlendPrefix(blend);
    expect(parsed).toEqual({
      status: "complete",
      header: {
        blenderVersion: "4.3",
        pointerSize: 8,
        endianness: "little",
      },
      scenes: [{ name: "Main Scene", startFrame: 1, endFrame: 250 }],
      thumbnail: {
        width: 2,
        height: 2,
        rgbaBottomUp: pixels,
      },
    });
  });

  it("parses a legacy 32-bit big-endian Blender 2.x header and stops at GLOB when TEST is absent", () => {
    const blend = concatBytes(
      ascii("BLENDER_V279"),
      legacyBlock({
        code: "REND",
        payload: rendPayload("Retro", 10, 120, 64, false),
        pointerSize: 4,
        littleEndian: false,
      }),
      legacyBlock({
        code: "GLOB",
        payload: new Uint8Array(8),
        pointerSize: 4,
        littleEndian: false,
      }),
      // A TEST block after GLOB must not be scanned.
      legacyBlock({
        code: "TEST",
        payload: testPayload(1, 1, new Uint8Array([1, 2, 3, 4]), false),
        pointerSize: 4,
        littleEndian: false,
      }),
    );

    const parsed = parseBlendPrefix(blend);
    expect(parsed).toEqual({
      status: "complete",
      header: {
        blenderVersion: "2.79",
        pointerSize: 4,
        endianness: "big",
      },
      scenes: [{ name: "Retro", startFrame: 10, endFrame: 120 }],
      thumbnail: null,
    });
  });

  it("parses a Blender 5.x 17-byte header with LargeBHead8 and 256-byte scene names", () => {
    const pixels = new Uint8Array([10, 20, 30, 255]);
    const blend = concatBytes(
      ascii("BLENDER17-01v0500"),
      largeBlock({
        code: "REND",
        payload: rendPayload("Blender 5 Scene / シーン", 1, 500, 256, true),
        littleEndian: true,
      }),
      largeBlock({
        code: "TEST",
        payload: testPayload(1, 1, pixels, true),
        littleEndian: true,
      }),
    );

    const parsed = parseBlendPrefix(blend);
    expect(parsed).toEqual({
      status: "complete",
      header: {
        blenderVersion: "5.0",
        pointerSize: 8,
        endianness: "little",
      },
      scenes: [{ name: "Blender 5 Scene / シーン", startFrame: 1, endFrame: 500 }],
      thumbnail: {
        width: 1,
        height: 1,
        rgbaBottomUp: pixels,
      },
    });
  });

  it("caps extracted scenes at 64 while still reading the following TEST thumbnail", () => {
    const rendBlocks = Array.from({ length: 70 }, (_, index) =>
      legacyBlock({
        code: "REND",
        payload: rendPayload(`Scene ${index + 1}`, 1, index + 10, 64, true),
        pointerSize: 8,
        littleEndian: true,
      }),
    );
    const blend = concatBytes(
      ascii("BLENDER-v306"),
      ...rendBlocks,
      legacyBlock({
        code: "TEST",
        payload: testPayload(1, 1, new Uint8Array([9, 8, 7, 255]), true),
        pointerSize: 8,
        littleEndian: true,
      }),
    );

    const parsed = parseBlendPrefix(blend);
    expect(parsed.status).toBe("complete");
    if (parsed.status !== "complete") throw new Error("Expected complete parse");
    expect(parsed.header.blenderVersion).toBe("3.6");
    expect(parsed.scenes).toHaveLength(64);
    expect(parsed.scenes[0]?.name).toBe("Scene 1");
    expect(parsed.scenes[63]?.name).toBe("Scene 64");
    expect(parsed.thumbnail?.width).toBe(1);
    expect(parsed.thumbnail?.height).toBe(1);
  });

  it("returns need-more-data progressively until the TEST block is complete", () => {
    const pixels = new Uint8Array(4 * 4 * 4).fill(128);
    const full = concatBytes(
      ascii("BLENDER-v402"),
      legacyBlock({
        code: "REND",
        payload: rendPayload("Stage", 1, 60, 64, true),
        pointerSize: 8,
        littleEndian: true,
      }),
      legacyBlock({
        code: "TEST",
        payload: testPayload(4, 4, pixels, true),
        pointerSize: 8,
        littleEndian: true,
      }),
    );

    expect(parseBlendPrefix(full.subarray(0, 5))).toEqual({
      status: "need-more-data",
      header: null,
      scenes: [],
    });
    expect(parseBlendPrefix(full.subarray(0, 12))).toEqual({
      status: "need-more-data",
      header: { blenderVersion: "4.2", pointerSize: 8, endianness: "little" },
      scenes: [],
    });
    const partial = parseBlendPrefix(full.subarray(0, full.byteLength - 4));
    expect(partial.status).toBe("need-more-data");
    if (partial.status === "need-more-data") {
      expect(partial.scenes).toEqual([{ name: "Stage", startFrame: 1, endFrame: 60 }]);
    }
    const complete = parseBlendPrefix(full);
    expect(complete.status).toBe("complete");
  });

  it("rejects out-of-bounds or mismatched TEST thumbnail payloads without crashing", () => {
    const oversized = concatBytes(
      ascii("BLENDER-v403"),
      legacyBlock({
        code: "TEST",
        payload: testPayload(257, 1, new Uint8Array(257 * 4), true),
        pointerSize: 8,
        littleEndian: true,
      }),
    );
    expect(parseBlendPrefix(oversized)).toMatchObject({ status: "complete", thumbnail: null });

    const mismatchedLength = concatBytes(
      ascii("BLENDER-v403"),
      legacyBlock({
        code: "TEST",
        payload: testPayload(2, 2, new Uint8Array(8), true),
        pointerSize: 8,
        littleEndian: true,
      }),
    );
    expect(parseBlendPrefix(mismatchedLength)).toMatchObject({
      status: "complete",
      thumbnail: null,
    });

    expect(parseBlendPrefix(ascii("NOTBLEND-v403"))).toEqual({ status: "invalid" });
    expect(parseBlendPrefix(ascii("BLENDER-x403"))).toEqual({ status: "invalid" });
    expect(parseBlendPrefix(ascii("BLENDER17-01v050a"))).toEqual({ status: "invalid" });
  });
});

describe("flipRgbaRowsVertically", () => {
  it("flips bottom-up RGBA8 rows to top-down order", () => {
    const bottomUp = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(flipRgbaRowsVertically(bottomUp, 2, 2)).toEqual(
      new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16, 1, 2, 3, 4, 5, 6, 7, 8]),
    );
  });
});

describe("blendPreviewSummaryUrl", () => {
  it("appends preview=blend-summary only to valid /api/assets/ URLs", () => {
    expect(blendPreviewSummaryUrl("https://code.example/api/assets/tok/scene.blend?rev=1")).toBe(
      "https://code.example/api/assets/tok/scene.blend?rev=1&preview=blend-summary",
    );
    expect(blendPreviewSummaryUrl("/api/assets/tok/scene.blend")).toBe(
      "/api/assets/tok/scene.blend?preview=blend-summary",
    );
    expect(blendPreviewSummaryUrl("blob:https://code.example/1234")).toBeNull();
    expect(blendPreviewSummaryUrl("file:///tmp/scene.blend")).toBeNull();
    expect(blendPreviewSummaryUrl("https://code.example/other/scene.blend")).toBeNull();
    expect(blendPreviewSummaryUrl("/api/assets/../../admin")).toBeNull();
    expect(
      blendPreviewSummaryUrl("https://user:pass@code.example/api/assets/tok/s.blend"),
    ).toBeNull();
  });
});
