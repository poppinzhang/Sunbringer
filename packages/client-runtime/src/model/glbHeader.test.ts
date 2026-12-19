import { expect, it } from "vite-plus/test";
import { GlbLoadError, inspectGlbHeader } from "./glbHeader.ts";

function glb(json = '{"asset":{"version":"2.0"}}', extraBytes = 0) {
  const encoded = new TextEncoder().encode(json);
  const length = Math.ceil(encoded.byteLength / 4) * 4;
  const bytes = new ArrayBuffer(20 + length + extraBytes);
  const view = new DataView(bytes);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, 20 + length, true);
  view.setUint32(12, length, true);
  view.setUint32(16, 0x4e4f534a, true);
  const jsonChunk = new Uint8Array(bytes, 20, length);
  jsonChunk.fill(0x20);
  jsonChunk.set(encoded);
  return bytes;
}

it("reads just the declared container and detects extensions from both lists", () => {
  expect(inspectGlbHeader(glb(undefined, 8))).toMatchObject({
    usesDraco: false,
    usesMeshopt: false,
    usesKtx2: false,
  });
  const bytes = glb(
    JSON.stringify({
      extensionsUsed: ["KHR_draco_mesh_compression", "KHR_texture_basisu"],
      extensionsRequired: ["EXT_meshopt_compression"],
      buffers: [{ byteLength: 4 }, { uri: "data:application/octet-stream;base64,AAAAAA==" }],
      images: [{ bufferView: 0 }, { uri: "DATA:image/png;base64,AAAA" }],
    }),
    12,
  );
  const view = new DataView(bytes);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint32(bytes.byteLength - 12, 4, true);
  view.setUint32(bytes.byteLength - 8, 0x004e4942, true);
  expect(inspectGlbHeader(bytes)).toMatchObject({
    usesDraco: true,
    usesMeshopt: true,
    usesKtx2: true,
  });
});

it("distinguishes unsupported versions from malformed headers and chunks", () => {
  const bytes = glb();
  const view = new DataView(bytes);
  view.setUint32(4, 1, true);
  expect(() => inspectGlbHeader(bytes)).toThrow(
    expect.objectContaining({ code: "unsupported-glb-version" }),
  );
  for (const length of [0, 11, 12, 19, bytes.byteLength - 1]) {
    expect(() => inspectGlbHeader(glb().slice(0, length))).toThrow(GlbLoadError);
  }
  for (const [offset, value] of [
    [0, 0],
    [8, 12],
    [8, bytes.byteLength - 4],
    [12, 0xffffffff],
    [16, 0],
  ] as const) {
    const changed = glb();
    new DataView(changed).setUint32(offset, value, true);
    expect(() => inspectGlbHeader(changed)).toThrow(
      expect.objectContaining({ code: "invalid-glb" }),
    );
  }
});

it("rejects invalid JSON, malformed resources, invalid UTF-8 and oversized JSON", () => {
  for (const json of [
    "{",
    "[]",
    "null",
    '{"images":{}}',
    '{"buffers":[null]}',
    '{"extensionsUsed":[1]}',
  ]) {
    expect(() => inspectGlbHeader(glb(json))).toThrow(GlbLoadError);
  }
  const invalidUtf8 = glb('{"name":"x"}');
  new Uint8Array(invalidUtf8)[29] = 0xff;
  expect(() => inspectGlbHeader(invalidUtf8)).toThrow(GlbLoadError);
  const large = glb("{}", 16 * 1024 * 1024);
  const view = new DataView(large);
  view.setUint32(8, large.byteLength, true);
  view.setUint32(12, large.byteLength - 20, true);
  new Uint8Array(large, 24).fill(0x20);
  expect(() => inspectGlbHeader(large)).toThrow(GlbLoadError);
});

it("rejects duplicate JSON chunks and truncated trailing chunks", () => {
  const second = new Uint8Array(glb('{"images":[{"uri":"../image.png"}]}'), 12);
  const bytes = glb("{}", second.length);
  const view = new DataView(bytes);
  view.setUint32(8, bytes.byteLength, true);
  new Uint8Array(bytes, 24).set(second);
  expect(() => inspectGlbHeader(bytes)).toThrow(GlbLoadError);
  view.setUint32(28, 0x004e4942, true);
  view.setUint32(8, bytes.byteLength - 4, true);
  expect(() => inspectGlbHeader(bytes)).toThrow(GlbLoadError);
  view.setUint32(8, 28, true);
  expect(() => inspectGlbHeader(bytes)).toThrow(GlbLoadError);
});

it.each(["buffers", "images"])("blocks every non-data URI in %s", (key) => {
  for (const uri of [
    "http://example.org/file",
    "https://example.org/file",
    "file:///tmp/file",
    "../secret.png",
    "//host/file",
    "blob:https://example.org/file",
    " data:,x",
    "",
    0,
    null,
  ]) {
    const bytes = glb(JSON.stringify({ [key]: [{}, { uri }] }));
    expect(() => inspectGlbHeader(bytes)).toThrow(
      expect.objectContaining({ code: "external-resource-blocked" }),
    );
  }
});
