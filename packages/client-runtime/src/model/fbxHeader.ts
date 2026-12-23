import * as Schema from "effect/Schema";

const BINARY_MAGIC = "Kaydara FBX Binary";
const MIN_EXPANDED_LIMIT = 128 * 1024 * 1024;
const VALUE_BYTES = new Map(
  Object.entries({ B: 1, C: 1, Y: 2, F: 4, I: 4, D: 8, L: 8, b: 1, c: 1, f: 4, i: 4, d: 8, l: 8 }),
);

const codes = [
  "fbx-invalid",
  "fbx-unsupported-version",
  "fbx-too-large-expanded",
  "fbx-empty",
  "fbx-timeout",
] as const;

export type FbxLoadErrorCode = (typeof codes)[number];

export class FbxLoadError extends Schema.TaggedError<FbxLoadError>()("FbxLoadError", {
  code: Schema.Literals(codes),
  cause: Schema.optional(Schema.Unknown),
}) {
  override get message() {
    return this.code;
  }
}

export const isFbxLoadError = Schema.is(FbxLoadError);

export const isBinaryFbx = (bytes: ArrayBuffer) =>
  new TextDecoder().decode(bytes.slice(0, BINARY_MAGIC.length)) === BINARY_MAGIC;

/** Real geometry expands two to three times. */
export const fbxExpandedLimit = (fileBytes: number) => Math.max(MIN_EXPANDED_LIMIT, fileBytes * 8);

/**
 * FBXLoader allocates every compressed array at the length the file declares, so a small file could
 * ask for gigabytes.
 */
export function checkFbxExpandedSize(bytes: ArrayBuffer) {
  if (!isBinaryFbx(bytes)) return;
  const limit = fbxExpandedLimit(bytes.byteLength);
  const view = new DataView(bytes);
  let offset = 23;
  let expanded = 0;
  const skip = (length: number) => {
    offset += length;
  };
  const uint32 = () => {
    skip(4);
    return view.getUint32(offset - 4, true);
  };
  try {
    const wide = uint32() >= 7500;
    const length = () => uint32() + (wide ? uint32() * 2 ** 32 : 0);
    // Child nodes follow their parent's properties, so one pass in file order visits all of them.
    while (offset < bytes.byteLength) {
      const end = length();
      const properties = length();
      length();
      skip(1 + view.getUint8(offset));
      if (end === 0) continue;
      for (let index = 0; index < properties; index++) {
        const type = String.fromCharCode(view.getUint8(offset));
        skip(1);
        if (type === "R" || type === "S") {
          skip(uint32());
          continue;
        }
        const size = VALUE_BYTES.get(type);
        if (size === undefined) return;
        if (type < "a") {
          skip(size);
          continue;
        }
        const count = uint32();
        const compressed = uint32() !== 0;
        const stored = uint32();
        skip(compressed ? stored : count * size);
        // The loader turns each element into one JavaScript number.
        expanded += count * 8;
        if (expanded > limit) throw new FbxLoadError({ code: "fbx-too-large-expanded" });
      }
    }
  } catch (cause) {
    // A read past the end is the file's footer or damage, which the loader reports itself.
    if (isFbxLoadError(cause)) throw cause;
  }
}
