import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

export const BlendCompression = Schema.Literals(["none", "gzip", "zstd"]);
export type BlendCompression = typeof BlendCompression.Type;

export const BlendEndianness = Schema.Literals(["little", "big"]);
export type BlendEndianness = typeof BlendEndianness.Type;

export const BlendSceneSummary = Schema.Struct({
  name: Schema.String,
  startFrame: Schema.Finite,
  endFrame: Schema.Finite,
});
export type BlendSceneSummary = typeof BlendSceneSummary.Type;

export const BlendPreviewThumbnail = Schema.Struct({
  width: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  height: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  pngBase64: Schema.String,
});
export type BlendPreviewThumbnail = typeof BlendPreviewThumbnail.Type;

export const BlendPreviewSummary = Schema.Struct({
  blenderVersion: Schema.String,
  pointerSize: Schema.Literals([4, 8]),
  endianness: BlendEndianness,
  compression: BlendCompression,
  sizeBytes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  scenes: Schema.Array(BlendSceneSummary),
  thumbnail: Schema.NullOr(BlendPreviewThumbnail),
});
export type BlendPreviewSummary = typeof BlendPreviewSummary.Type;
