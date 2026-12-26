import {
  type AnimationClip,
  Box3,
  DataTexture,
  Group,
  Light,
  Line,
  Loader,
  LoadingManager,
  Mesh,
  Texture,
  Vector3,
  type Material,
  type Object3D,
} from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";
import { TGALoader } from "three/addons/loaders/TGALoader.js";
import { checkFbxExpandedSize, fbxExpandedLimit, FbxLoadError, isBinaryFbx } from "./fbxHeader.ts";
import type { ParsedModel } from "./glbViewer.ts";
import { hasRenderableSkeleton } from "./skeletonVisual.ts";

const CURVE_COLOR = 0x808791;

/**
 * FBXLoader rejects a text file as unknown when any of 20 characters it samples from the first 191
 * matches one in the binary signature. A leading comment keeps the file's own text out of the sample.
 */
function padTextHeader(bytes: ArrayBuffer) {
  const comment = new TextEncoder().encode(`${";".repeat(191)}\n`);
  const padded = new Uint8Array(comment.length + bytes.byteLength);
  padded.set(comment);
  padded.set(new Uint8Array(bytes), comment.length);
  return padded.buffer;
}

class UndecodedImageLoader extends Loader<Texture> {
  override load() {
    return new Texture();
  }
}

function parseScene(loader: FBXLoader, bytes: ArrayBuffer) {
  const blobUrls: string[] = [];
  const createObjectURL = URL.createObjectURL;
  // FBXLoader never revokes its texture URLs and does not report them. parse() is synchronous, so
  // only its own calls pass through here.
  URL.createObjectURL = (source) => {
    const url = createObjectURL.call(URL, source);
    blobUrls.push(url);
    return url;
  };
  const release = () => blobUrls.forEach((url) => URL.revokeObjectURL(url));
  try {
    return { scene: loader.parse(bytes, ""), release };
  } catch (cause) {
    release();
    throw new FbxLoadError({
      code: /version not supported/.test(String(cause)) ? "fbx-unsupported-version" : "fbx-invalid",
      cause,
    });
  } finally {
    URL.createObjectURL = createObjectURL;
  }
}

/** The viewer has its own lights. A light can parent meshes, so its place in the tree stays. */
function removeLights(scene: Object3D) {
  const lights: Light[] = [];
  scene.traverse((node) => {
    if (node instanceof Light) lights.push(node);
  });
  for (const light of lights) {
    const group = new Group().copy(light, false);
    if (light.children.length > 0) group.add(...light.children);
    light.parent?.add(group);
    light.removeFromParent();
  }
}

/** A texture that never loaded draws black, so the material falls back to its own color. */
function removeMissingTextures(scene: Object3D) {
  const materials = new Set<Material>();
  scene.traverse((node) => {
    if (node instanceof Mesh)
      for (const material of [node.material].flat()) materials.add(material);
  });
  let missing = false;
  for (const material of materials) {
    for (const [key, value] of Object.entries(material)) {
      if (!(value instanceof Texture) || value.version > 0) continue;
      Object.assign(material, { [key]: null });
      missing = true;
    }
  }
  return missing;
}

/**
 * A few bytes can become gigabytes while parsing: FBXLoader adds a key for every 180 degrees between
 * two rotation keys, and a TGA header alone sets the size of its pixels.
 */
function parsedSize(scene: Object3D, animations: readonly AnimationClip[]) {
  const arrays = new Set<{ readonly byteLength: number }>();
  for (const clip of animations)
    for (const track of clip.tracks) arrays.add(track.times).add(track.values);
  scene.traverse((node) => {
    if (!(node instanceof Mesh || node instanceof Line)) return;
    const { attributes, morphAttributes } = node.geometry;
    for (const attribute of [attributes, morphAttributes].flatMap(Object.values).flat())
      arrays.add(attribute.array);
    for (const material of [node.material].flat())
      for (const value of Object.values(material))
        if (value instanceof DataTexture && value.image.data) arrays.add(value.image.data);
  });
  let sum = 0;
  for (const array of arrays) sum += array.byteLength;
  return sum;
}

export async function loadFbx(bytes: ArrayBuffer, signal?: AbortSignal): Promise<ParsedModel> {
  signal?.throwIfAborted();
  checkFbxExpandedSize(bytes);
  // A file can name any URL or path as a texture. "data:," fails to decode without a request.
  const manager = new LoadingManager().setURLModifier((url) =>
    /^(?:blob|data):/i.test(url) ? url : "data:,",
  );
  manager.addHandler(/\.tga$/i, new TGALoader(manager));
  // The guard Worker has no DOM to decode images with.
  if (typeof document === "undefined") manager.addHandler(/./, new UndecodedImageLoader(manager));

  const { promise: settled, resolve, reject } = Promise.withResolvers<void>();
  const abort = () => {
    manager.abort();
    reject(signal?.reason);
  };
  manager.onLoad = resolve;
  // Holds onLoad until parse() has requested every texture, and fires it for a file with none.
  manager.itemStart("fbx");
  const source = isBinaryFbx(bytes) ? bytes : padTextHeader(bytes);
  const { scene, release } = parseScene(new FBXLoader(manager), source);
  try {
    signal?.addEventListener("abort", abort, { once: true });
    manager.itemEnd("fbx");
    await settled;
  } finally {
    signal?.removeEventListener("abort", abort);
    release();
  }

  if (parsedSize(scene, scene.animations) > fbxExpandedLimit(bytes.byteLength))
    throw new FbxLoadError({ code: "fbx-too-large-expanded" });

  removeLights(scene);
  scene.traverse((node) => {
    // FBX curves have no color; the loader's dark blue is hard to see on a dark background.
    if (node instanceof Line) node.material.color.set(CURVE_COLOR);
  });
  // Exporters add an empty default take.
  const animations = scene.animations.filter((clip) => clip.duration > 0);
  const missingTextures = removeMissingTextures(scene);
  scene.updateMatrixWorld(true);
  const radius = new Box3().setFromObject(scene).getSize(new Vector3()).length();
  if ((radius <= 0 || !Number.isFinite(radius)) && !hasRenderableSkeleton(scene, animations)) {
    throw new FbxLoadError({ code: "fbx-empty" });
  }
  return {
    scene,
    scenes: [scene],
    animations,
    missingTextures,
  };
}
