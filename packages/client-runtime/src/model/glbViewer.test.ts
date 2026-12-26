import {
  AnimationClip,
  Bone,
  Box3,
  BoxGeometry,
  Color,
  GridHelper,
  Group,
  InstancedMesh,
  LineSegments,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Texture,
  Vector3,
  VectorKeyframeTrack,
  WebGLCubeRenderTarget,
  type PerspectiveCamera,
  type Scene,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createGlbViewer, disposeModelResources, type ModelParser } from "./glbViewer.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function triangle(overrides: Record<string, unknown> = {}) {
  const values = new Float32Array([0, 0, 0, 2, 0, 0, 0, 4, 6, 0, 1, 1, 2, 3, 2, 2, 3]);
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "Triangle", mesh: 0, translation: [1, 2, 3] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [{ byteLength: values.byteLength }],
      bufferViews: [
        { buffer: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 8 },
        { buffer: 0, byteOffset: 44, byteLength: 24 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3",
          min: [0, 0, 0],
          max: [2, 4, 6],
        },
        { bufferView: 1, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
        { bufferView: 2, componentType: 5126, count: 2, type: "VEC3" },
      ],
      animations: [
        {
          name: "Move",
          channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
          samplers: [{ input: 1, output: 2 }],
        },
      ],
      ...overrides,
    }),
  );
  const padded = Math.ceil(json.byteLength / 4) * 4;
  const bytes = new ArrayBuffer(28 + padded + values.byteLength);
  new Uint32Array(bytes, 0, 5).set([0x46546c67, 2, bytes.byteLength, padded, 0x4e4f534a]);
  new Uint8Array(bytes, 20, padded).fill(0x20).set(json);
  new Uint32Array(bytes, 20 + padded, 2).set([values.byteLength, 0x004e4942]);
  new Float32Array(bytes, 28 + padded).set(values);
  return bytes;
}

function skeletonGlb(options: { readonly singleBone?: boolean } = {}) {
  if (options.singleBone) {
    const json = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ name: "Root" }],
        skins: [{ joints: [0] }],
      }),
    );
    const padded = Math.ceil(json.byteLength / 4) * 4;
    const bytes = new ArrayBuffer(20 + padded);
    new Uint32Array(bytes, 0, 5).set([0x46546c67, 2, bytes.byteLength, padded, 0x4e4f534a]);
    new Uint8Array(bytes, 20, padded).fill(0x20).set(json);
    return bytes;
  }
  const values = new Float32Array([0, 1, 0, 4, 0, 2, 4, 0]);
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: "Root", translation: [1, 2, 3], children: [1] },
        { name: "Spine", translation: [0, 2, 0], children: [2] },
        { name: "Tip", translation: [0, 2, 0] },
      ],
      skins: [{ joints: [0, 1, 2] }],
      buffers: [{ byteLength: values.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 8 },
        { buffer: 0, byteOffset: 8, byteLength: 24 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
        { bufferView: 1, componentType: 5126, count: 2, type: "VEC3" },
      ],
      animations: [
        {
          name: "Wave",
          channels: [{ sampler: 0, target: { node: 2, path: "translation" } }],
          samplers: [{ input: 0, output: 1 }],
        },
      ],
    }),
  );
  const padded = Math.ceil(json.byteLength / 4) * 4;
  const bytes = new ArrayBuffer(28 + padded + values.byteLength);
  new Uint32Array(bytes, 0, 5).set([0x46546c67, 2, bytes.byteLength, padded, 0x4e4f534a]);
  new Uint8Array(bytes, 20, padded).fill(0x20).set(json);
  new Uint32Array(bytes, 20 + padded, 2).set([values.byteLength, 0x004e4942]);
  new Float32Array(bytes, 28 + padded).set(values);
  return bytes;
}

function fixture(parse?: ModelParser) {
  const releaseEnvironment = vi.fn();
  const gpu = {
    createEnvironment() {
      const target = new WebGLCubeRenderTarget();
      target.addEventListener("dispose", releaseEnvironment);
      return target;
    },
    releaseEnvironment,
    setDrawingBufferSize: vi.fn(),
    render: vi.fn<(scene: Scene, camera: PerspectiveCamera) => void>(),
    dispose: vi.fn(),
  };
  const pending = new Map<number, FrameRequestCallback>();
  let now = 0;
  let id = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    pending.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => pending.delete(handle));
  const document = new EventTarget();
  const canvas = new EventTarget() as HTMLCanvasElement;
  Object.assign(canvas, {
    ownerDocument: document,
    clientHeight: 400,
    style: {},
    setPointerCapture() {},
    releasePointerCapture() {},
  });
  const onContextLost = vi.fn();
  const onContextRestored = vi.fn();
  const viewer = createGlbViewer(
    { canvas, onContextLost, onContextRestored, ...(parse ? { parse } : {}) },
    gpu,
  );
  viewer.resize(600, 400, 3);
  function draw(ms = 16) {
    now += ms;
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback(now);
  }
  function drag() {
    // OrbitControls listens for moves and releases on the document.
    for (const [target, type, clientX] of [
      [canvas, "pointerdown", 0],
      [document, "pointermove", 60],
      [document, "pointerup", 60],
    ] as const) {
      target.dispatchEvent(
        Object.assign(new Event(type), { pointerId: 1, button: 0, clientX, clientY: 30 }),
      );
    }
  }
  return { gpu, viewer, draw, pending, canvas, drag, onContextLost, onContextRestored };
}

it.each([0.01, 10000])(
  "frames a translated model at scale %s in landscape and portrait",
  async (scale) => {
    const { gpu, viewer, draw } = fixture();
    const stats = await viewer.load(
      triangle({
        nodes: [
          { name: "Triangle", mesh: 0, translation: [1, 2, 3], scale: [scale, scale, scale] },
        ],
      }),
    );
    expect(stats.dimensions.width).toBeCloseTo(2 * scale);
    expect(stats.dimensions.height).toBeCloseTo(4 * scale);
    expect(stats.dimensions.depth).toBeCloseTo(6 * scale);
    viewer.setGridVisible(true);
    for (const [width, height] of [
      [600, 400],
      [240, 700],
    ] as const) {
      viewer.resize(width, height, 3);
      draw();
      expect(gpu.setDrawingBufferSize).toHaveBeenLastCalledWith(width, height, 2);
      const [scene, camera] = gpu.render.mock.lastCall!;
      const grid = scene.children.find((child) => child instanceof GridHelper)!;
      expect(grid.visible).toBe(true);
      expect(grid.position.y).toBeCloseTo(-2 * scale);
      const root = scene.children.find((child) => child instanceof Group)!;
      const box = new Box3().setFromObject(root);
      expect(box.getCenter(new Vector3()).length()).toBeCloseTo(0);
      camera.updateMatrixWorld();
      for (const x of [box.min.x, box.max.x]) {
        for (const y of [box.min.y, box.max.y]) {
          for (const z of [box.min.z, box.max.z]) {
            const point = new Vector3(x, y, z).project(camera);
            expect(Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z))).toBeLessThan(
              1,
            );
          }
        }
      }
    }
    viewer.dispose();
  },
);

it("counts indexed, unindexed and instanced triangles and restores shared wireframes", async () => {
  const parsed = await new GLTFLoader().parseAsync(triangle(), "");
  const solid = new MeshStandardMaterial();
  const wire = new MeshStandardMaterial({ wireframe: true });
  const box = new BoxGeometry();
  parsed.scene.add(new Mesh(box, [solid, wire]), new InstancedMesh(box, solid, 3));
  vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValueOnce(parsed);
  const { viewer, draw, pending } = fixture();
  viewer.setWireframe(true);
  const stats = await viewer.load(triangle());
  expect(stats).toMatchObject({
    meshCount: 3,
    materialCount: 3,
    triangleCount: 49,
    boneCount: 0,
    skeletonOnly: false,
    animations: [{ index: 0, name: "Move", duration: 1 }],
  });
  expect(solid.wireframe).toBe(true);
  viewer.setWireframe(false);
  expect(solid.wireframe).toBe(false);
  expect(wire.wireframe).toBe(true);
  draw();
  expect(pending.size).toBe(0);
  viewer.dispose();
});

it("coalesces redraws, settles orbit damping and resets the camera without residual momentum", async () => {
  const { gpu, viewer, pending, draw, drag } = fixture();
  await viewer.load(triangle());
  viewer.setGridVisible(true);
  viewer.setTheme("light");
  draw();
  expect(pending.size).toBe(0);
  expect(gpu.render).toHaveBeenCalledOnce();
  const [, camera] = gpu.render.mock.lastCall!;
  const start = camera.position.clone();
  drag();
  draw();
  expect(camera.position.distanceTo(start)).toBeGreaterThan(0);
  expect(pending.size).toBe(1);
  for (let i = 0; i < 120; i++) draw();
  expect(pending.size).toBe(0);
  drag();
  viewer.resetCamera();
  draw();
  expect(camera.position.distanceTo(start)).toBeCloseTo(0);
  expect(pending.size).toBe(0);
  viewer.dispose();
});

function bitmapTexture() {
  class Bitmap {
    close = vi.fn();
  }
  vi.stubGlobal("ImageBitmap", Bitmap);
  const image = new Bitmap();
  const texture = new Texture();
  texture.image = image;
  return { image, texture };
}

it("animates only while playing and visible, and regenerates the studio after context loss", async () => {
  const { gpu, viewer, draw, pending, canvas, onContextLost, onContextRestored } = fixture();
  await viewer.load(triangle());
  draw();
  const [scene] = gpu.render.mock.lastCall!;
  const node = scene.getObjectByName("Triangle");
  if (!(node instanceof Mesh) || !(node.material instanceof MeshStandardMaterial)) {
    throw new Error("Expected a triangle with a standard material");
  }
  const { image, texture } = bitmapTexture();
  node.material.map = texture;
  const releaseTexture = vi.spyOn(texture, "dispose");
  expect(node.position.x).toBe(1);
  expect(pending.size).toBe(0);
  viewer.setPlaying(true);
  draw();
  draw(50);
  expect(node.position.x).toBeCloseTo(1.05);
  viewer.setPlaying(false);
  expect(pending.size).toBe(0);
  viewer.setPlaying(true);
  viewer.setVisibility(false);
  viewer.setTheme("light");
  expect(pending.size).toBe(0);
  viewer.setVisibility(true);
  draw(5000);
  expect(node.position.x).toBeCloseTo(1.05);
  expect(pending.size).toBe(1);
  const loss = new Event("webglcontextlost", { cancelable: true });
  canvas.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  expect(onContextLost).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
  expect(gpu.releaseEnvironment).toHaveBeenCalledOnce();
  expect(releaseTexture).toHaveBeenCalledOnce();
  expect(image.close).not.toHaveBeenCalled();
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  draw(5000);
  expect(onContextRestored).toHaveBeenCalledOnce();
  expect(node.position.x).toBeCloseTo(1.05);
  expect(pending.size).toBe(1);
  viewer.setAnimation(null);
  draw();
  expect(node.position.x).toBe(1);
  expect(pending.size).toBe(0);
  viewer.setAnimation(0);
  draw();
  expect(pending.size).toBe(1);
  viewer.dispose();
  viewer.dispose();
  expect(pending.size).toBe(0);
  expect(gpu.releaseEnvironment).toHaveBeenCalledTimes(2);
  expect(gpu.dispose).toHaveBeenCalledOnce();
  expect(image.close).toHaveBeenCalledOnce();
  canvas.dispatchEvent(new Event("webglcontextlost"));
  expect(onContextLost).toHaveBeenCalledOnce();
});

it("releases each shared resource across all scenes once, including shared bitmaps", () => {
  const { image, texture } = bitmapTexture();
  const otherTexture = texture.clone();
  const material = new MeshStandardMaterial({ map: texture, normalMap: otherTexture });
  const geometry = new BoxGeometry();
  const mesh = new InstancedMesh(geometry, material, 2);
  const releases = [mesh, material, geometry, texture, otherTexture].map((resource) =>
    vi.spyOn(resource, "dispose"),
  );
  disposeModelResources(mesh, new Mesh(geometry, material));
  for (const release of releases) expect(release).toHaveBeenCalledOnce();
  expect(image.close).toHaveBeenCalledOnce();
});

it("checks the container before parsing, blocks external resources again in the loader and keeps the old model on failure", async () => {
  const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync");
  const { gpu, viewer, draw } = fixture();
  await expect(viewer.load(new ArrayBuffer(0))).rejects.toMatchObject({ code: "invalid-glb" });
  await expect(viewer.load(triangle({ images: [{ uri: "file:///foo" }] }))).rejects.toMatchObject({
    code: "external-resource-blocked",
  });
  await expect(
    viewer.load(triangle({ extensionsRequired: ["KHR_texture_basisu"] })),
  ).rejects.toMatchObject({ code: "unsupported-ktx2" });
  expect(parse).not.toHaveBeenCalled();
  await viewer.load(triangle({ extensionsUsed: ["EXT_meshopt_compression"] }));
  const loader = parse.mock.contexts[0];
  if (!(loader instanceof GLTFLoader)) throw new Error("Expected a GLTF loader");
  expect(loader.meshoptDecoder).toBeTruthy();
  expect(() => loader.manager.resolveURL("https://example.org/image")).toThrow(
    "external-resource-blocked",
  );
  expect(loader.manager.resolveURL("blob:test")).toBe("blob:test");
  expect(loader.manager.resolveURL("data:,x")).toBe("data:,x");
  await expect(viewer.load(triangle({ scenes: [] }))).rejects.toMatchObject({
    code: "invalid-glb",
  });
  await expect(viewer.load(skeletonGlb({ singleBone: true }))).rejects.toMatchObject({
    code: "invalid-glb",
  });
  draw();
  expect(gpu.render.mock.lastCall![0].getObjectByName("Triangle")).toBeDefined();
  viewer.dispose();
});

it.each(["abort", "dispose", "replace"])(
  "releases a parse that finishes after %s",
  async (operation) => {
    const parsed = await new GLTFLoader().parseAsync(triangle(), "");
    const mesh = parsed.scene.getObjectByName("Triangle") as Mesh;
    const release = vi.spyOn(mesh.geometry, "dispose");
    const deferred = Promise.withResolvers<typeof parsed>();
    vi.spyOn(GLTFLoader.prototype, "parseAsync").mockReturnValueOnce(deferred.promise);
    const { viewer } = fixture();
    const controller = new AbortController();
    const loading = expect(viewer.load(triangle(), controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    if (operation === "abort") controller.abort();
    if (operation === "dispose") viewer.dispose();
    if (operation === "replace") await viewer.load(triangle());
    await loading;
    deferred.resolve(parsed);
    await deferred.promise;
    expect(release).toHaveBeenCalledOnce();
    expect(parsed.scene.parent).toBeNull();
    viewer.dispose();
  },
);

it("frames, animates, themes, recovers, and disposes a skeleton-only model", async () => {
  const { gpu, viewer, draw, pending, canvas, onContextLost, onContextRestored } = fixture();
  const stats = await viewer.load(skeletonGlb());
  expect(stats).toMatchObject({
    meshCount: 0,
    triangleCount: 0,
    materialCount: 0,
    boneCount: 3,
    skeletonOnly: true,
    animations: [{ index: 0, name: "Wave", duration: 1 }],
  });
  expect(stats.dimensions.height).toBeCloseTo(6);

  viewer.setGridVisible(true);
  draw();
  const [scene, camera] = gpu.render.mock.lastCall!;
  const grid = scene.children.find((child) => child instanceof GridHelper)!;
  expect(grid.position.y).toBeCloseTo(-3);

  const root = scene.children.find((child) => child instanceof Group)!;
  const lines = root.getObjectsByProperty("isLineSegments", true)[0] as LineSegments;
  const joints = root.getObjectsByProperty("isInstancedMesh", true)[0] as InstancedMesh;
  expect(lines).toBeInstanceOf(LineSegments);
  expect(joints).toBeInstanceOf(InstancedMesh);
  expect(joints.count).toBe(3);

  const box = new Box3().setFromObject(root);
  camera.updateMatrixWorld();
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) {
        const point = new Vector3(x, y, z).project(camera);
        expect(Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z))).toBeLessThan(1);
      }
    }
  }

  // Leaf joint marker (Tip) is scaled down relative to interior joint marker (Spine).
  const spineMatrix = new Matrix4();
  const tipMatrix = new Matrix4();
  joints.getMatrixAt(1, spineMatrix);
  joints.getMatrixAt(2, tipMatrix);
  const spineScale = new Vector3().setFromMatrixScale(spineMatrix);
  const tipScale = new Vector3().setFromMatrixScale(tipMatrix);
  expect(tipScale.x).toBeLessThan(spineScale.x);

  // Wireframe mode leaves skeleton visual materials unaffected.
  const jointMaterial = joints.material as MeshStandardMaterial;
  viewer.setWireframe(true);
  expect(jointMaterial.wireframe).toBe(false);

  // Theme changes update both joint and link colors.
  const colorAttr = lines.geometry.getAttribute("color");
  const expectedLightParent = new Color("#2563eb");
  const expectedLightChild = new Color("#64748b");
  viewer.setTheme("light");
  expect(jointMaterial.color.getHexString()).toBe("1d4ed8");
  expect(colorAttr.getX(0)).toBeCloseTo(expectedLightParent.r);
  expect(colorAttr.getY(0)).toBeCloseTo(expectedLightParent.g);
  expect(colorAttr.getZ(0)).toBeCloseTo(expectedLightParent.b);
  expect(colorAttr.getX(1)).toBeCloseTo(expectedLightChild.r);
  expect(colorAttr.getY(1)).toBeCloseTo(expectedLightChild.g);
  expect(colorAttr.getZ(1)).toBeCloseTo(expectedLightChild.b);

  const expectedDarkParent = new Color("#7dd3fc");
  viewer.setTheme("dark");
  expect(jointMaterial.color.getHexString()).toBe("bae6fd");
  expect(colorAttr.getX(0)).toBeCloseTo(expectedDarkParent.r);

  // Animation playback updates skeleton line vertices and joint instance matrices.
  const posAttr = lines.geometry.getAttribute("position");
  const initialTipLineX = posAttr.getX(3);
  const initialTipLineY = posAttr.getY(3);
  const initialTipJointPos = new Vector3().setFromMatrixPosition(tipMatrix);
  expect(initialTipLineX).toBeCloseTo(1);
  expect(initialTipLineY).toBeCloseTo(8);
  expect(initialTipJointPos.x).toBeCloseTo(1);
  expect(initialTipJointPos.y).toBeCloseTo(8);

  viewer.setPlaying(true);
  draw();
  draw(50);
  joints.getMatrixAt(2, tipMatrix);
  const animatedTipJointPos = new Vector3().setFromMatrixPosition(tipMatrix);
  expect(posAttr.getX(3)).toBeCloseTo(1.1);
  expect(animatedTipJointPos.x).toBeCloseTo(1.1);

  // WebGL context loss releases GPU buffers and restores cleanly.
  const linkGeometryDispose = vi.spyOn(lines.geometry, "dispose");
  const linkMaterialDispose = vi.spyOn(lines.material as MeshStandardMaterial, "dispose");
  const jointGeometryDispose = vi.spyOn(joints.geometry, "dispose");
  const jointMaterialDispose = vi.spyOn(jointMaterial, "dispose");
  const jointsDispose = vi.spyOn(joints, "dispose");

  canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  expect(onContextLost).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
  expect(linkGeometryDispose).toHaveBeenCalledOnce();
  expect(jointGeometryDispose).toHaveBeenCalledOnce();
  expect(jointsDispose).toHaveBeenCalledOnce();

  canvas.dispatchEvent(new Event("webglcontextrestored"));
  draw();
  expect(onContextRestored).toHaveBeenCalledOnce();
  expect(pending.size).toBe(1);

  // Selecting rest pose (null) restores true bind pose (Tip at y = 6, x = 1).
  viewer.setAnimation(null);
  draw();
  joints.getMatrixAt(2, tipMatrix);
  const restTipJointPos = new Vector3().setFromMatrixPosition(tipMatrix);
  expect(posAttr.getX(3)).toBeCloseTo(1);
  expect(posAttr.getY(3)).toBeCloseTo(6);
  expect(restTipJointPos.x).toBeCloseTo(1);
  expect(restTipJointPos.y).toBeCloseTo(6);

  // Disposal releases skeleton geometry, materials, and instanced buffers.
  viewer.dispose();
  expect(linkGeometryDispose).toHaveBeenCalledTimes(2);
  expect(linkMaterialDispose).toHaveBeenCalledTimes(2);
  expect(jointGeometryDispose).toHaveBeenCalledTimes(2);
  expect(jointMaterialDispose).toHaveBeenCalledTimes(2);
  expect(jointsDispose).toHaveBeenCalledTimes(2);
});

it("keeps a root-animated skeleton centered across clip playback and rest pose, and probes later clips", async () => {
  const root = new Group();
  root.name = "Armature";
  const hips = new Bone();
  hips.name = "Hips";
  const head = new Bone();
  head.name = "Head";
  head.position.set(0, 4, 0);
  hips.add(head);
  root.add(hips);
  const clip = new AnimationClip("BakedArmature", 1, [
    new VectorKeyframeTrack("Armature.position", [0, 1], [0, 10, 0, 0, 10, 0]),
  ]);

  const rootRun = fixture(async () => ({ scene: root, scenes: [root], animations: [clip] }));
  await rootRun.viewer.load(new ArrayBuffer(0));
  rootRun.draw();
  const [scene] = rootRun.gpu.render.mock.lastCall!;
  scene.updateMatrixWorld(true);
  expect(hips.getWorldPosition(new Vector3()).y).toBeCloseTo(-2);
  expect(head.getWorldPosition(new Vector3()).y).toBeCloseTo(2);

  rootRun.viewer.setAnimation(null);
  rootRun.draw();
  scene.updateMatrixWorld(true);
  expect(hips.getWorldPosition(new Vector3()).y).toBeCloseTo(-12);
  expect(head.getWorldPosition(new Vector3()).y).toBeCloseTo(-8);
  rootRun.viewer.dispose();
  expect(root.parent).toBeNull();

  // Collapsed bind pose whose clip 0 has duration 0 and clip 1 separates bones only after t = 0.
  const collapsed = new Group();
  const base = new Bone();
  base.name = "Base";
  const tip = new Bone();
  tip.name = "Tip";
  base.add(tip);
  collapsed.add(base);
  const emptyClip = new AnimationClip("Empty", 0, []);
  const laterClip = new AnimationClip("Grow", 1, [
    new VectorKeyframeTrack("Tip.position", [0, 1], [0, 0, 0, 0, 4, 0]),
  ]);
  const collapsedRun = fixture(async () => ({
    scene: collapsed,
    scenes: [collapsed],
    animations: [emptyClip, laterClip],
  }));
  const stats = await collapsedRun.viewer.load(new ArrayBuffer(0));
  expect(stats.skeletonOnly).toBe(true);
  expect(stats.dimensions.height).toBeGreaterThan(0);
  collapsedRun.viewer.dispose();
});
