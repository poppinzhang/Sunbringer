import type {
  BlendCompression,
  BlendEndianness,
  BlendPreviewSummary,
  BlendPreviewThumbnail,
  BlendSceneSummary,
} from "@t3tools/contracts/blendPreview";

import { parseUrl } from "./url.ts";

export type {
  BlendCompression,
  BlendEndianness,
  BlendPreviewSummary,
  BlendPreviewThumbnail,
  BlendSceneSummary,
};

export interface BlendHeaderInfo {
  readonly blenderVersion: string;
  readonly pointerSize: 4 | 8;
  readonly endianness: BlendEndianness;
}

export interface BlendRawThumbnail {
  readonly width: number;
  readonly height: number;
  readonly rgbaBottomUp: Uint8Array;
}

export type BlendPrefixParseResult =
  | { readonly status: "invalid" }
  | {
      readonly status: "need-more-data";
      readonly header: BlendHeaderInfo | null;
      readonly scenes: readonly BlendSceneSummary[];
    }
  | {
      readonly status: "complete";
      readonly header: BlendHeaderInfo;
      readonly scenes: readonly BlendSceneSummary[];
      readonly thumbnail: BlendRawThumbnail | null;
    };

export const BLEND_PREVIEW_SUMMARY_QUERY_PARAM = "preview";
export const BLEND_PREVIEW_SUMMARY_QUERY_VALUE = "blend-summary";
export const BLEND_MAX_EXPANDED_BYTES = 128 * 1024 * 1024;

const BLENDER_MAGIC = [0x42, 0x4c, 0x45, 0x4e, 0x44, 0x45, 0x52] as const;
const MAX_BLEND_SCENES = 64;
const MAX_REND_BLOCKS_SCANNED = 512;
const MAX_REND_PAYLOAD_BYTES = 64 * 1024;
const MAX_THUMBNAIL_DIMENSION = 256;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function isAsciiDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= 0x30 && byte <= 0x39;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function formatLegacyBlenderVersion(raw: string): string {
  const major = Number(raw[0]);
  const minorRaw = raw.slice(1);
  if (major >= 3) return `${major}.${Number(minorRaw)}`;
  return `${major}.${minorRaw}`;
}

function formatLargeBlenderVersion(raw: string): string {
  const major = Number(raw.slice(0, 2));
  const minor = Number(raw.slice(2, 4));
  return `${major}.${minor}`;
}

export function detectBlendCompression(bytes: Uint8Array): BlendCompression | null {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return "gzip";
  }
  if (bytes.byteLength >= 4) {
    const isStandardZstd =
      bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd;
    const isSkippableZstd =
      (bytes[0]! & 0xf0) === 0x50 && bytes[1] === 0x2a && bytes[2] === 0x4d && bytes[3] === 0x18;
    if (isStandardZstd || isSkippableZstd) {
      return "zstd";
    }
  }
  if (
    bytes.byteLength >= BLENDER_MAGIC.length &&
    BLENDER_MAGIC.every((value, index) => bytes[index] === value)
  ) {
    return "none";
  }
  return null;
}

export function flipRgbaRowsVertically(
  rgbaBottomUp: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rowBytes = width * 4;
  const topDown = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const srcStart = (height - 1 - y) * rowBytes;
    topDown.set(rgbaBottomUp.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return topDown;
}

export function parseBlendPrefix(bytes: Uint8Array): BlendPrefixParseResult {
  const magicCheckLen = Math.min(bytes.byteLength, BLENDER_MAGIC.length);
  for (let i = 0; i < magicCheckLen; i += 1) {
    if (bytes[i] !== BLENDER_MAGIC[i]) return { status: "invalid" };
  }
  if (bytes.byteLength < 12) {
    return { status: "need-more-data", header: null, scenes: [] };
  }

  let header: BlendHeaderInfo;
  let offset: number;
  let blockHeaderSize: number;
  let largeBHead = false;

  const formatByte = bytes[7]!;
  if (formatByte === 0x5f || formatByte === 0x2d) {
    const endianByte = bytes[8]!;
    if (endianByte !== 0x76 && endianByte !== 0x56) return { status: "invalid" };
    if (!isAsciiDigit(bytes[9]) || !isAsciiDigit(bytes[10]) || !isAsciiDigit(bytes[11])) {
      return { status: "invalid" };
    }
    const pointerSize: 4 | 8 = formatByte === 0x5f ? 4 : 8;
    header = {
      blenderVersion: formatLegacyBlenderVersion(asciiAt(bytes, 9, 3)),
      pointerSize,
      endianness: endianByte === 0x76 ? "little" : "big",
    };
    offset = 12;
    blockHeaderSize = 16 + pointerSize;
  } else if (formatByte === 0x31 && bytes[8] === 0x37) {
    // Blender 5.x 17-byte header: BLENDER17-01v0500
    if (bytes.byteLength < 17) {
      return { status: "need-more-data", header: null, scenes: [] };
    }
    const pointerByte = bytes[9]!;
    const endianByte = bytes[12]!;
    if (
      pointerByte !== 0x2d ||
      !isAsciiDigit(bytes[10]) ||
      !isAsciiDigit(bytes[11]) ||
      (endianByte !== 0x76 && endianByte !== 0x56) ||
      !isAsciiDigit(bytes[13]) ||
      !isAsciiDigit(bytes[14]) ||
      !isAsciiDigit(bytes[15]) ||
      !isAsciiDigit(bytes[16])
    ) {
      return { status: "invalid" };
    }
    header = {
      blenderVersion: formatLargeBlenderVersion(asciiAt(bytes, 13, 4)),
      pointerSize: 8,
      endianness: endianByte === 0x76 ? "little" : "big",
    };
    offset = 17;
    blockHeaderSize = 32;
    largeBHead = true;
  } else {
    return { status: "invalid" };
  }

  const littleEndian = header.endianness === "little";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scenes: BlendSceneSummary[] = [];
  let rendBlocksScanned = 0;

  while (true) {
    if (offset + blockHeaderSize > bytes.byteLength) {
      return { status: "need-more-data", header, scenes };
    }

    const code = asciiAt(bytes, offset, 4);
    let payloadLen: number;
    if (largeBHead) {
      // LargeBHead8 layout: code[4], sdnaIdx i32, oldPtr u64, len i64, count i64.
      const lenBigInt = view.getBigInt64(offset + 16, littleEndian);
      if (lenBigInt < 0n || lenBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
        return { status: "complete", header, scenes, thumbnail: null };
      }
      payloadLen = Number(lenBigInt);
    } else {
      payloadLen = view.getInt32(offset + 4, littleEndian);
      if (payloadLen < 0) {
        return { status: "complete", header, scenes, thumbnail: null };
      }
    }

    const payloadStart = offset + blockHeaderSize;

    if (code === "REND") {
      rendBlocksScanned += 1;
      if (rendBlocksScanned > MAX_REND_BLOCKS_SCANNED || payloadLen > MAX_REND_PAYLOAD_BYTES) {
        return { status: "complete", header, scenes, thumbnail: null };
      }
      if (payloadStart + payloadLen > bytes.byteLength) {
        return { status: "need-more-data", header, scenes };
      }
      if (payloadLen >= 8 && scenes.length < MAX_BLEND_SCENES) {
        const startFrame = view.getInt32(payloadStart, littleEndian);
        const endFrame = view.getInt32(payloadStart + 4, littleEndian);
        const nameBytes = bytes.subarray(payloadStart + 8, payloadStart + payloadLen);
        const nullIndex = nameBytes.indexOf(0);
        const rawName = nullIndex === -1 ? nameBytes : nameBytes.subarray(0, nullIndex);
        const name = utf8Decoder.decode(rawName);
        scenes.push({ name, startFrame, endFrame });
      }
      offset = payloadStart + payloadLen;
      continue;
    }

    if (code === "TEST") {
      if (payloadLen < 8) {
        return { status: "complete", header, scenes, thumbnail: null };
      }
      if (payloadStart + 8 > bytes.byteLength) {
        return { status: "need-more-data", header, scenes };
      }
      const width = view.getInt32(payloadStart, littleEndian);
      const height = view.getInt32(payloadStart + 4, littleEndian);
      const validDimensions =
        width >= 1 &&
        width <= MAX_THUMBNAIL_DIMENSION &&
        height >= 1 &&
        height <= MAX_THUMBNAIL_DIMENSION;
      if (!validDimensions || payloadLen !== 8 + width * height * 4) {
        return { status: "complete", header, scenes, thumbnail: null };
      }
      if (payloadStart + payloadLen > bytes.byteLength) {
        return { status: "need-more-data", header, scenes };
      }
      return {
        status: "complete",
        header,
        scenes,
        thumbnail: {
          width,
          height,
          rgbaBottomUp: bytes.slice(payloadStart + 8, payloadStart + payloadLen),
        },
      };
    }

    // Any other block (GLOB, DNA1, ENDB, etc.) means TEST is absent.
    return { status: "complete", header, scenes, thumbnail: null };
  }
}

export function blendPreviewSummaryUrl(src: string): string | null {
  if (src.startsWith("/api/assets/")) {
    const resolved = parseUrl(src, "http://blend.local");
    if (!resolved || !resolved.pathname.startsWith("/api/assets/")) return null;
    resolved.searchParams.set(BLEND_PREVIEW_SUMMARY_QUERY_PARAM, BLEND_PREVIEW_SUMMARY_QUERY_VALUE);
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  }
  const resolved = parseUrl(src);
  if (!resolved || (resolved.protocol !== "http:" && resolved.protocol !== "https:")) return null;
  if (!resolved.pathname.startsWith("/api/assets/") || resolved.username || resolved.password) {
    return null;
  }
  resolved.searchParams.set(BLEND_PREVIEW_SUMMARY_QUERY_PARAM, BLEND_PREVIEW_SUMMARY_QUERY_VALUE);
  return resolved.href;
}
