import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

const codes = [
  "invalid-glb",
  "unsupported-glb-version",
  "external-resource-blocked",
  "unsupported-ktx2",
  "decoder-unavailable",
] as const;

export type GlbLoadErrorCode = (typeof codes)[number];

export class GlbLoadError extends Schema.TaggedError<GlbLoadError>()("GlbLoadError", {
  code: Schema.Literals(codes),
  cause: Schema.optional(Schema.Unknown),
}) {
  override get message() {
    return this.code;
  }
}

export const isGlbLoadError = Schema.is(GlbLoadError);

export interface GlbHeader {
  readonly extensionsUsed: readonly string[];
  readonly extensionsRequired: readonly string[];
  readonly usesDraco: boolean;
  readonly usesMeshopt: boolean;
  readonly usesKtx2: boolean;
}

function invalid(cause?: unknown): never {
  throw new GlbLoadError({ code: "invalid-glb", cause });
}

const isExtensions = Schema.is(Schema.Array(Schema.String));

function extensions(value: unknown) {
  if (value === undefined) return [];
  if (!isExtensions(value)) invalid();
  return value;
}

function checkResources(entries: unknown) {
  if (entries === undefined) return;
  if (!Array.isArray(entries)) invalid();
  for (const entry of entries) {
    if (!Predicate.isObject(entry)) invalid();
    if ("uri" in entry && (typeof entry.uri !== "string" || !/^data:/i.test(entry.uri))) {
      throw new GlbLoadError({ code: "external-resource-blocked" });
    }
  }
}

export function inspectGlbHeader(bytes: ArrayBuffer): GlbHeader {
  if (bytes.byteLength < 12) invalid();
  const view = new DataView(bytes);
  if (view.getUint32(0, true) !== GLB_MAGIC) invalid();
  if (view.getUint32(4, true) !== 2) {
    throw new GlbLoadError({ code: "unsupported-glb-version" });
  }
  const length = view.getUint32(8, true);
  if (length < 20 || length > bytes.byteLength || view.getUint32(16, true) !== JSON_CHUNK)
    invalid();
  const jsonLength = view.getUint32(12, true);
  if (jsonLength > MAX_JSON_BYTES || 20 + jsonLength > length) invalid();

  // GLTFLoader uses the last JSON chunk. Never let it parse a different document.
  let offset = 20 + jsonLength;
  while (offset < length) {
    if (offset + 8 > length || view.getUint32(offset + 4, true) === JSON_CHUNK) invalid();
    offset += 8 + view.getUint32(offset, true);
    if (offset > length) invalid();
  }

  let document: unknown;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(bytes, 20, jsonLength),
    );
    document = JSON.parse(json);
  } catch (cause) {
    invalid(cause);
  }
  if (!Predicate.isObject(document)) invalid();
  checkResources(document.buffers);
  checkResources(document.images);
  const extensionsUsed = extensions(document.extensionsUsed);
  const extensionsRequired = extensions(document.extensionsRequired);
  const uses = (name: string) => extensionsUsed.includes(name) || extensionsRequired.includes(name);
  return {
    extensionsUsed,
    extensionsRequired,
    usesDraco: uses("KHR_draco_mesh_compression"),
    usesMeshopt: uses("EXT_meshopt_compression"),
    usesKtx2: uses("KHR_texture_basisu"),
  };
}
