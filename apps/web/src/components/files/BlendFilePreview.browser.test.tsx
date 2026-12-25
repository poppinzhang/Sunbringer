import type { BlendPreviewSummary } from "@t3tools/shared/blendPreview";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { ModelFilePreview } from "./ModelFilePreview";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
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

function createTestBlend(options?: {
  readonly empty?: boolean;
  readonly includeThumbnail?: boolean;
}): Uint8Array<ArrayBuffer> {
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
  const typeLengths = [1, 2, 4, 4, 0, 46, 36, 12, 4, 12];
  const structs: ReadonlyArray<{
    readonly typeIdx: number;
    readonly fields: ReadonlyArray<readonly [number, number]>;
  }> = [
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

  const cList = (items: readonly string[]) =>
    concatBytes(...items.map((item) => concatBytes(encoder.encode(item), new Uint8Array([0]))));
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

  const rendPayload = new Uint8Array(72);
  new DataView(rendPayload.buffer).setInt32(0, 1, true);
  new DataView(rendPayload.buffer).setInt32(4, 120, true);
  rendPayload.set(encoder.encode("HeroScene"), 8);

  const parts: Uint8Array[] = [
    encoder.encode("BLENDER-v403"),
    block("REND", 0, 0n, 1, rendPayload),
  ];

  if (options?.includeThumbnail) {
    const testPayload = new Uint8Array(8 + 16);
    const testDv = new DataView(testPayload.buffer);
    testDv.setInt32(0, 2, true);
    testDv.setInt32(4, 2, true);
    testPayload.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255], 8);
    parts.push(block("TEST", 0, 0n, 1, testPayload));
  }

  if (!options?.empty) {
    const verts: readonly [number, number, number][] = [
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
    const mloopBytes = new Uint8Array(12);
    const mloopDv = new DataView(mloopBytes.buffer);
    mloopDv.setInt32(0, 0, true);
    mloopDv.setInt32(4, 1, true);
    mloopDv.setInt32(8, 2, true);
    const mpolyBytes = new Uint8Array(12);
    const mpolyDv = new DataView(mpolyBytes.buffer);
    mpolyDv.setInt32(0, 0, true);
    mpolyDv.setInt32(4, 3, true);

    const meshBytes = new Uint8Array(36);
    const meshDv = new DataView(meshBytes.buffer);
    meshDv.setBigUint64(0, 0x2000n, true);
    meshDv.setBigUint64(8, 0x3000n, true);
    meshDv.setBigUint64(16, 0x4000n, true);
    meshDv.setInt32(24, 3, true);
    meshDv.setInt32(28, 3, true);
    meshDv.setInt32(32, 1, true);

    const objBytes = new Uint8Array(46);
    const objDv = new DataView(objBytes.buffer);
    objDv.setInt16(0, 1, true);
    objDv.setBigUint64(2, 0x1000n, true);
    objDv.setFloat32(34, 1, true);
    objDv.setFloat32(38, 1, true);
    objDv.setFloat32(42, 1, true);

    parts.push(
      block("OB\0\0", 0, 0x5000n, 1, objBytes),
      block("ME\0\0", 1, 0x1000n, 1, meshBytes),
      block("DATA", 2, 0x2000n, 3, mvertBytes),
      block("DATA", 3, 0x3000n, 3, mloopBytes),
      block("DATA", 4, 0x4000n, 1, mpolyBytes),
    );
  }

  const dna1Payload = concatBytes(
    encoder.encode("SDNANAME"),
    u32(names.length),
    align4(cList(names)),
    encoder.encode("TYPE"),
    u32(types.length),
    align4(cList(types)),
    encoder.encode("TLEN"),
    align4(u16List(typeLengths)),
    encoder.encode("STRC"),
    u32(structs.length),
    ...structs.map((s) =>
      u16List([s.typeIdx, s.fields.length, ...s.fields.flatMap(([t, n]) => [t, n])]),
    ),
  );
  parts.push(block("DNA1", 0, 0x9000n, 1, dna1Payload), block("ENDB", 0, 0n, 0, new Uint8Array(0)));
  return concatBytes(...parts);
}

describe("BlendFilePreview two-stage .blend support", () => {
  it("shows Stage 1 summary with embedded thumbnail, opens Stage 2 interactive 3D, and returns to summary", async () => {
    const blendBytes = createTestBlend({ includeThumbnail: true });
    const summary: BlendPreviewSummary = {
      blenderVersion: "4.3",
      pointerSize: 8,
      endianness: "little",
      compression: "zstd",
      sizeBytes: blendBytes.byteLength,
      scenes: [{ name: "HeroScene", startFrame: 1, endFrame: 120 }],
      thumbnail: { width: 1, height: 1, pngBase64: ONE_PIXEL_PNG_BASE64 },
    };

    const assetUrl = `${window.location.origin}/api/assets/tok/character.blend`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === `${assetUrl}?preview=blend-summary`) {
        return Promise.resolve(
          new Response(JSON.stringify(summary), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      }
      if (requestUrl === assetUrl) {
        return Promise.resolve(
          new Response(blendBytes, {
            status: 200,
            headers: {
              "content-type": "application/x-blender",
              "content-length": String(blendBytes.byteLength),
            },
          }),
        );
      }
      return originalFetch(input, init);
    });

    const onOpenDefault = vi.fn();
    const onReveal = vi.fn();
    await using screen = await render(
      <div className="flex h-[480px] w-[640px] flex-col">
        <ModelFilePreview
          src={assetUrl}
          name="character.blend"
          onOpenDefault={onOpenDefault}
          onReveal={onReveal}
          revealLabel="Reveal in Finder"
        />
      </div>,
    );

    await expect
      .element(screen.getByRole("img", { name: "Blender preview thumbnail: character.blend" }))
      .toBeVisible();
    await expect.element(screen.getByText("Blender 4.3")).toBeVisible();
    await expect.element(screen.getByText("zstd")).toBeVisible();
    await expect.element(screen.getByText("HeroScene")).toBeVisible();
    await expect.element(screen.getByText("Frames 1–120")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpenDefault).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Reveal in Finder" }));
    expect(onReveal).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByRole("button", { name: "3D preview" }));
    await expect.element(screen.getByLabelText("3D model preview: character.blend")).toBeVisible();
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Summary" }));
    await expect
      .element(screen.getByRole("img", { name: "Blender preview thumbnail: character.blend" }))
      .toBeVisible();
  });

  it("renders a clean fallback when the embedded thumbnail is missing and recovers from Stage 2 empty scenes", async () => {
    const emptyBlend = createTestBlend({ empty: true });
    const summary: BlendPreviewSummary = {
      blenderVersion: "5.0",
      pointerSize: 8,
      endianness: "little",
      compression: "none",
      sizeBytes: emptyBlend.byteLength,
      scenes: [],
      thumbnail: null,
    };

    const assetUrl = `${window.location.origin}/api/assets/tok/empty.blend`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === `${assetUrl}?preview=blend-summary`) {
        return Promise.resolve(
          new Response(JSON.stringify(summary), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      }
      if (requestUrl === assetUrl) {
        return Promise.resolve(
          new Response(emptyBlend, {
            status: 200,
            headers: { "content-type": "application/x-blender" },
          }),
        );
      }
      return originalFetch(input, init);
    });

    await using screen = await render(
      <div className="flex h-[480px] w-[640px] flex-col">
        <ModelFilePreview src={assetUrl} name="empty.blend" />
      </div>,
    );

    await expect.element(screen.getByText("No embedded thumbnail")).toBeVisible();
    await expect.element(screen.getByText("Blender 5.0")).toBeVisible();
    await expect.element(screen.getByText("Uncompressed")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "3D preview" }));
    await expect
      .element(
        screen.getByRole("alert").getByText("This Blender file has no previewable 3D geometry."),
      )
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Back to summary" }));
    await expect.element(screen.getByText("No embedded thumbnail")).toBeVisible();
  });

  it("inspects a local draft blob .blend file inside AttachmentFilePreview and opens Stage 2 3D", async () => {
    const blendBytes = createTestBlend({ includeThumbnail: true });
    const file = new Blob([blendBytes], { type: "application/x-blender" });

    await using screen = await render(
      <div className="flex h-[480px] w-[640px] flex-col">
        <AttachmentFilePreview
          name="draft-scene.blend"
          mimeType="application/x-blender"
          sizeBytes={blendBytes.byteLength}
          file={file}
        />
      </div>,
    );

    await expect
      .element(screen.getByRole("img", { name: "Blender preview thumbnail: draft-scene.blend" }))
      .toBeVisible();
    await expect.element(screen.getByText("Blender 4.3")).toBeVisible();
    await expect.element(screen.getByText("HeroScene")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "3D preview" }));
    await expect
      .element(screen.getByLabelText("3D model preview: draft-scene.blend"))
      .toBeVisible();
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
  });

  it("rejects uncompressed .blend files over 128 MiB in Stage 2 without downloading or offering Load anyway", async () => {
    const oversizedBytes = 130 * 1024 * 1024;
    const summary: BlendPreviewSummary = {
      blenderVersion: "4.3",
      pointerSize: 8,
      endianness: "little",
      compression: "none",
      sizeBytes: oversizedBytes,
      scenes: [],
      thumbnail: null,
    };
    const assetUrl = `${window.location.origin}/api/assets/tok/huge.blend`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    let rawFetchCount = 0;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === `${assetUrl}?preview=blend-summary`) {
        return Promise.resolve(
          new Response(JSON.stringify(summary), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      }
      if (requestUrl === assetUrl) {
        rawFetchCount += 1;
      }
      return originalFetch(input, init);
    });

    await using screen = await render(
      <div className="flex h-[480px] w-[640px] flex-col">
        <ModelFilePreview src={assetUrl} name="huge.blend" />
      </div>,
    );

    await expect.element(screen.getByText("Blender 4.3")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "3D preview" }));
    await expect
      .element(
        screen
          .getByRole("alert")
          .getByText("The expanded Blender file is too large to preview safely."),
      )
      .toBeVisible();
    expect(rawFetchCount).toBe(0);
    await expect
      .element(screen.getByRole("button", { name: "Load anyway" }))
      .not.toBeInTheDocument();
  });

  it("falls back to bounded prefix parsing when the summary URL streams non-JSON bytes", async () => {
    const blendBytes = createTestBlend({ includeThumbnail: true });
    const assetUrl = `${window.location.origin}/api/assets/tok/download`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === `${assetUrl}?preview=blend-summary`) {
        return Promise.resolve(
          new Response(blendBytes, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(blendBytes.byteLength),
            },
          }),
        );
      }
      return originalFetch(input, init);
    });

    await using screen = await render(
      <div className="flex h-[480px] w-[640px] flex-col">
        <ModelFilePreview src={assetUrl} name="download" mimeType="application/x-blender" />
      </div>,
    );

    await expect
      .element(screen.getByRole("img", { name: "Blender preview thumbnail: download" }))
      .toBeVisible();
    await expect.element(screen.getByText("Blender 4.3")).toBeVisible();
    await expect.element(screen.getByText("HeroScene")).toBeVisible();
  });

  it("keeps the 3D stage active when Try again triggers a parent remount", async () => {
    const blendBytes = createTestBlend({ includeThumbnail: true });
    const summary: BlendPreviewSummary = {
      blenderVersion: "4.3",
      pointerSize: 8,
      endianness: "little",
      compression: "none",
      sizeBytes: blendBytes.byteLength,
      scenes: [{ name: "HeroScene", startFrame: 1, endFrame: 120 }],
      thumbnail: { width: 1, height: 1, pngBase64: ONE_PIXEL_PNG_BASE64 },
    };
    const assetUrl = `${window.location.origin}/api/assets/tok/retry.blend`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    let rawCalls = 0;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl === `${assetUrl}?preview=blend-summary`) {
        return Promise.resolve(
          new Response(JSON.stringify(summary), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      }
      if (requestUrl === assetUrl) {
        rawCalls += 1;
        if (rawCalls === 1) {
          return Promise.resolve(new Response("gone", { status: 404 }));
        }
        return Promise.resolve(
          new Response(blendBytes, {
            status: 200,
            headers: {
              "content-type": "application/x-blender",
              "content-length": String(blendBytes.byteLength),
            },
          }),
        );
      }
      return originalFetch(input, init);
    });

    function ParentRemountHost() {
      const [revision, setRevision] = useState(0);
      const [blendStage, setBlendStage] = useState<"summary" | "3d">("summary");
      return (
        <div className="flex h-[480px] w-[640px] flex-col">
          <ModelFilePreview
            key={revision}
            src={assetUrl}
            name="retry.blend"
            blendStage={blendStage}
            onBlendStageChange={setBlendStage}
            onRetry={() => setRevision((value) => value + 1)}
          />
        </div>
      );
    }

    await using screen = await render(<ParentRemountHost />);

    await expect.element(screen.getByText("Blender 4.3")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "3D preview" }));
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await expect.element(screen.getByLabelText("3D model preview: retry.blend")).toBeVisible();
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
  });
});
