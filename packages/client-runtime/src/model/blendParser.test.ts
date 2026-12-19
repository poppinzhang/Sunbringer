import * as NodeZlib from "node:zlib";

import { Box3, Mesh, Vector3 } from "three";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { BlendLoadError, parseBlendModel } from "./blendParser.ts";
import { createGlbViewer } from "./glbViewer.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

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

function align4(bytes: Uint8Array): Uint8Array {
  const pad = (4 - (bytes.byteLength % 4)) % 4;
  if (pad === 0) return bytes;
  const out = new Uint8Array(bytes.byteLength + pad);
  out.set(bytes);
  return out;
}

function cStringList(items: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  return concatBytes(
    ...items.map((item) => concatBytes(encoder.encode(item), new Uint8Array([0]))),
  );
}

function buildMinimalBlend(options?: {
  readonly empty?: boolean;
  readonly vertices?: readonly [number, number, number][];
}): ArrayBuffer {
  const encoder = new TextEncoder();
  const names = [
    "type",
    "*data",
    "loc[3]",
    "rot[3]",
    "size[3]",
    "*mvert",
    "*mloop",
    "*mpoly",
    "totvert",
    "totloop",
    "totpoly",
    "co[3]",
    "v",
    "loopstart",
    "totloop",
    "mat_nr",
    "flag",
    "pad",
  ];
  const types = [
    "char",
    "short",
    "int",
    "float",
    "void",
    "Object",
    "Mesh",
    "MVert",
    "MLoop",
    "MPoly",
  ];
  const typeLengths = [1, 2, 4, 4, 0, 56, 36, 12, 4, 12];
  const structs: ReadonlyArray<{
    readonly typeIdx: number;
    readonly fields: ReadonlyArray<readonly [number, number]>;
  }> = [
    // js-blend packs struct fields strictly by SDNA type length without implicit padding.
    {
      typeIdx: 5,
      fields: [
        [1, 0],
        [4, 1],
        [3, 2],
        [3, 3],
        [3, 4],
      ],
    },
    {
      typeIdx: 6,
      fields: [
        [7, 5],
        [8, 6],
        [9, 7],
        [2, 8],
        [2, 9],
        [2, 10],
      ],
    },
    { typeIdx: 7, fields: [[3, 11]] },
    { typeIdx: 8, fields: [[2, 12]] },
    {
      typeIdx: 9,
      fields: [
        [2, 13],
        [2, 14],
        [1, 15],
        [0, 16],
        [0, 17],
      ],
    },
  ];
  typeLengths[5] = 46;

  function u32(value: number): Uint8Array {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, true);
    return buf;
  }
  function u16List(values: readonly number[]): Uint8Array {
    const buf = new Uint8Array(values.length * 2);
    const dv = new DataView(buf.buffer);
    values.forEach((v, i) => dv.setUint16(i * 2, v, true));
    return buf;
  }

  const dna1Payload = concatBytes(
    encoder.encode("SDNANAME"),
    u32(names.length),
    align4(cStringList(names)),
    encoder.encode("TYPE"),
    u32(types.length),
    align4(cStringList(types)),
    encoder.encode("TLEN"),
    align4(u16List(typeLengths)),
    encoder.encode("STRC"),
    u32(structs.length),
    ...structs.map((s) =>
      u16List([s.typeIdx, s.fields.length, ...s.fields.flatMap(([t, n]) => [t, n])]),
    ),
  );

  function block(
    code: string,
    sdnaIdx: number,
    oldPtr: bigint,
    count: number,
    payload: Uint8Array,
  ) {
    const out = new Uint8Array(24 + payload.byteLength);
    out.set(encoder.encode(code.slice(0, 4).padEnd(4, "\0")), 0);
    const dv = new DataView(out.buffer);
    dv.setInt32(4, payload.byteLength, true);
    dv.setBigUint64(8, oldPtr, true);
    dv.setInt32(16, sdnaIdx, true);
    dv.setInt32(20, count, true);
    out.set(payload, 24);
    return out;
  }

  const parts: Uint8Array[] = [encoder.encode("BLENDER-v306")];

  if (!options?.empty) {
    // Blender Z-up vertices: notice (0, 0, 4) in Blender Z-up maps to (0, 4, 0) in Three.js Y-up.
    const verts = options?.vertices ?? [
      [0, 0, 0],
      [2, 0, 0],
      [0, 0, 4],
    ];
    const mvertBytes = new Uint8Array(verts.length * 12);
    const mvertDv = new DataView(mvertBytes.buffer);
    verts.forEach(([x, y, z], i) => {
      mvertDv.setFloat32(i * 12, x, true);
      mvertDv.setFloat32(i * 12 + 4, y, true);
      mvertDv.setFloat32(i * 12 + 8, z, true);
    });

    const mloopBytes = new Uint8Array(3 * 4);
    const mloopDv = new DataView(mloopBytes.buffer);
    mloopDv.setInt32(0, 0, true);
    mloopDv.setInt32(4, 1, true);
    mloopDv.setInt32(8, 2, true);

    const mpolyBytes = new Uint8Array(12);
    const mpolyDv = new DataView(mpolyBytes.buffer);
    mpolyDv.setInt32(0, 0, true); // loopstart
    mpolyDv.setInt32(4, 3, true); // totloop
    mpolyDv.setInt16(8, 0, true); // mat_nr
    mpolyDv.setUint8(10, 0); // flag

    const ptrMesh = 0x1000n;
    const ptrVerts = 0x2000n;
    const ptrLoops = 0x3000n;
    const ptrPolys = 0x4000n;
    const ptrObj = 0x5000n;

    const meshBytes = new Uint8Array(36);
    const meshDv = new DataView(meshBytes.buffer);
    meshDv.setBigUint64(0, ptrVerts, true);
    meshDv.setBigUint64(8, ptrLoops, true);
    meshDv.setBigUint64(16, ptrPolys, true);
    meshDv.setInt32(24, verts.length, true);
    meshDv.setInt32(28, 3, true);
    meshDv.setInt32(32, 1, true);

    const objBytes = new Uint8Array(46);
    const objDv = new DataView(objBytes.buffer);
    objDv.setInt16(0, 1, true); // OB_MESH = 1
    objDv.setBigUint64(2, ptrMesh, true);
    // loc = (0,0,0), rot = (0,0,0), size = (1,1,1)
    objDv.setFloat32(34, 1, true);
    objDv.setFloat32(38, 1, true);
    objDv.setFloat32(42, 1, true);

    parts.push(
      block("OB\0\0", 0, ptrObj, 1, objBytes),
      block("ME\0\0", 1, ptrMesh, 1, meshBytes),
      block("DATA", 2, ptrVerts, verts.length, mvertBytes),
      block("DATA", 3, ptrLoops, 3, mloopBytes),
      block("DATA", 4, ptrPolys, 1, mpolyBytes),
    );
  }

  parts.push(block("DNA1", 0, 0x9000n, 1, dna1Payload), block("ENDB", 0, 0n, 0, new Uint8Array(0)));
  const bytes = concatBytes(...parts);
  return toArrayBuffer(bytes);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

describe("parseBlendModel", () => {
  it("parses raw, gzip, and zstd .blend files and preserves Blender Z-up -> Three.js Y-up orientation", async () => {
    const raw = buildMinimalBlend();
    const gzip = toArrayBuffer(new Uint8Array(NodeZlib.gzipSync(new Uint8Array(raw))));
    const zstd = toArrayBuffer(new Uint8Array(NodeZlib.zstdCompressSync(new Uint8Array(raw))));

    for (const payload of [raw, gzip, zstd]) {
      const parsed = await parseBlendModel(payload, new AbortController().signal);
      expect(parsed.scenes).toEqual([parsed.scene]);
      expect(parsed.animations).toEqual([]);
      const meshes: Mesh[] = [];
      parsed.scene.traverse((node) => {
        if (node instanceof Mesh) meshes.push(node);
      });
      expect(meshes).toHaveLength(1);
      // Blender Z-up triangle (0,0,0), (2,0,0), (0,0,4) -> Three.js Y-up width=2, height=4, depth=0.
      const size = new Box3().setFromObject(parsed.scene).getSize(new Vector3());
      expect(size.x).toBeCloseTo(2);
      expect(size.y).toBeCloseTo(4);
      expect(size.z).toBeCloseTo(0);
    }
  });

  it("rejects invalid magic, big-endian files, and empty .blend scenes with typed BlendLoadError codes", async () => {
    const signal = new AbortController().signal;
    await expect(
      parseBlendModel(new Uint8Array([1, 2, 3, 4]).buffer, signal),
    ).rejects.toMatchObject({ code: "blend-invalid" });

    const bigEndian = new TextEncoder().encode("BLENDER-V306").buffer;
    await expect(parseBlendModel(bigEndian, signal)).rejects.toMatchObject({
      code: "blend-parse-failed",
    });

    await expect(parseBlendModel(buildMinimalBlend({ empty: true }), signal)).rejects.toMatchObject(
      { code: "blend-empty" },
    );
  });

  it("enforces expanded byte caps for raw, gzip, and zstd payloads before parsing", async () => {
    const signal = new AbortController().signal;
    const raw = buildMinimalBlend();
    const tinyLimit = 64;

    await expect(
      parseBlendModel(raw, signal, { maxExpandedBytes: tinyLimit }),
    ).rejects.toMatchObject({ code: "blend-too-large-expanded" });

    const gzipBomb = toArrayBuffer(new Uint8Array(NodeZlib.gzipSync(new Uint8Array(4096))));
    await expect(
      parseBlendModel(gzipBomb, signal, { maxExpandedBytes: tinyLimit }),
    ).rejects.toMatchObject({ code: "blend-too-large-expanded" });

    const zstdBomb = toArrayBuffer(new Uint8Array(NodeZlib.zstdCompressSync(new Uint8Array(4096))));
    await expect(
      parseBlendModel(zstdBomb, signal, { maxExpandedBytes: tinyLimit }),
    ).rejects.toMatchObject({ code: "blend-too-large-expanded" });

    // Streaming zstd frame (omits Frame_Content_Size) must also enforce the expanded limit.
    const streamingZstd = await new Promise<ArrayBuffer>((resolve, reject) => {
      const compressor = NodeZlib.createZstdCompress();
      const chunks: Buffer[] = [];
      compressor.on("data", (chunk: Buffer) => chunks.push(chunk));
      compressor.on("error", reject);
      compressor.on("end", () => resolve(toArrayBuffer(new Uint8Array(Buffer.concat(chunks)))));
      compressor.end(new Uint8Array(4096));
    });
    await expect(
      parseBlendModel(streamingZstd, signal, { maxExpandedBytes: tinyLimit }),
    ).rejects.toMatchObject({ code: "blend-too-large-expanded" });
  });

  it("rejects crafted streaming zstd frames with oversized sliding windows immediately", async () => {
    // Zstd magic (4B), FHD=0x00 (streaming, no Frame_Content_Size), Window_Descriptor=0x88 (wl=27 => 128 MiB),
    // followed by a minimal raw 1-byte block (last=1, type=0, size=1).
    const craftedStreaming = new Uint8Array([
      0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x88, 0x09, 0x00, 0x00, 0x41,
    ]);
    await expect(
      parseBlendModel(toArrayBuffer(craftedStreaming), new AbortController().signal),
    ).rejects.toMatchObject({ code: "blend-too-large-expanded" });
  });

  it("rejects crafted SDNA fields with huge array dimensions without exhausting memory", async () => {
    const encoder = new TextEncoder();
    const u32 = (value: number) => {
      const buf = new Uint8Array(4);
      new DataView(buf.buffer).setUint32(0, value, true);
      return buf;
    };
    const u16List = (values: readonly number[]) => {
      const buf = new Uint8Array(values.length * 2);
      const dv = new DataView(buf.buffer);
      values.forEach((v, i) => dv.setUint16(i * 2, v, true));
      return buf;
    };
    const block = (
      code: string,
      sdnaIdx: number,
      oldPtr: bigint,
      count: number,
      payload: Uint8Array,
    ) => {
      const out = new Uint8Array(24 + payload.byteLength);
      out.set(encoder.encode(code.slice(0, 4).padEnd(4, "\0")), 0);
      const dv = new DataView(out.buffer);
      dv.setInt32(4, payload.byteLength, true);
      dv.setBigUint64(8, oldPtr, true);
      dv.setInt32(16, sdnaIdx, true);
      dv.setInt32(20, count, true);
      out.set(payload, 24);
      return out;
    };
    const dna1 = concatBytes(
      encoder.encode("SDNANAME"),
      u32(1),
      align4(cStringList(["x[60000000]"])),
      encoder.encode("TYPE"),
      u32(2),
      align4(cStringList(["int", "Bomb"])),
      encoder.encode("TLEN"),
      align4(u16List([4, 4])),
      encoder.encode("STRC"),
      u32(1),
      u16List([1, 1, 0, 0]),
    );
    const crafted = concatBytes(
      encoder.encode("BLENDER-v306"),
      block("OB\0\0", 0, 0x1000n, 1, new Uint8Array(4)),
      block("DNA1", 0, 0x9000n, 1, dna1),
      block("ENDB", 0, 0n, 0, new Uint8Array(0)),
    );
    await expect(
      parseBlendModel(toArrayBuffer(crafted), new AbortController().signal),
    ).rejects.toMatchObject({ code: "blend-parse-failed" });
  });

  it("blocks external textures via setTextureLoader(() => null) and rejects external LoadingManager URLs", async () => {
    const importer = await import("@threepipe/plugin-blend-importer/three");
    const parseSpy = vi.spyOn(importer.BlendLoader.prototype, "parseAsync");

    await parseBlendModel(buildMinimalBlend(), new AbortController().signal);
    const loader = parseSpy.mock.contexts[0];
    if (!(loader instanceof importer.BlendLoader)) {
      throw new Error("Expected a BlendLoader instance");
    }
    expect(loader.maxTextureSize).toBe(1024);
    expect(() => loader.manager.resolveURL("https://example.com/texture.png")).toThrow(
      "External resources are disabled",
    );
  });

  it("aborts cleanly when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    await expect(parseBlendModel(buildMinimalBlend(), controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("integrates with createModelViewer and surfaces BlendLoadError without wrapping as GlbLoadError", async () => {
    const gpu = {
      createEnvironment: () => ({ texture: null, dispose: vi.fn() }) as never,
      setDrawingBufferSize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
    };
    const canvas = Object.assign(new EventTarget(), {
      getRootNode: () => new EventTarget(),
      clientHeight: 400,
      style: {},
      setPointerCapture() {},
      releasePointerCapture() {},
    }) as unknown as HTMLCanvasElement;

    const viewer = createGlbViewer({ canvas, parse: parseBlendModel }, gpu);
    const stats = await viewer.load(buildMinimalBlend());
    expect(stats.meshCount).toBe(1);
    expect(stats.triangleCount).toBe(1);
    expect(stats.dimensions.width).toBeCloseTo(2);
    expect(stats.dimensions.height).toBeCloseTo(4);

    const err = await viewer.load(buildMinimalBlend({ empty: true })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BlendLoadError);
    expect((err as BlendLoadError).code).toBe("blend-empty");
    viewer.dispose();
  });
});
