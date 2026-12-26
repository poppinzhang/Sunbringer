import {
  ACESFilmicToneMapping,
  AnimationMixer,
  Box3,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  InstancedMesh,
  Line,
  LoadingManager,
  Mesh,
  PerspectiveCamera,
  PMREMGenerator,
  Points,
  Scene,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
  Vector3,
  WebGLRenderer,
  type AnimationClip,
  type Material,
  type Object3D,
  type WebGLRenderTarget,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createRenderScheduler } from "../device/renderScheduler.ts";
import { GlbLoadError, inspectGlbHeader, isGlbLoadError } from "./glbHeader.ts";
import {
  collectBones,
  createSkeletonVisual,
  measureSkeletonBounds,
  type SkeletonVisual,
} from "./skeletonVisual.ts";

export { GlbLoadError, type GlbLoadErrorCode, isGlbLoadError } from "./glbHeader.ts";

export type GlbViewerTheme = "dark" | "light";

export interface ParsedModel {
  readonly scene: Object3D;
  readonly scenes: readonly Object3D[];
  readonly animations: readonly AnimationClip[];
  readonly missingTextures?: boolean;
}

export type ModelParser = (bytes: ArrayBuffer, signal: AbortSignal) => Promise<ParsedModel>;

export interface GlbViewerOptions {
  readonly canvas: HTMLCanvasElement;
  readonly theme?: GlbViewerTheme;
  readonly parse?: ModelParser;
  readonly onContextLost?: () => void;
  readonly onContextRestored?: () => void;
}

export interface GlbModelStats {
  readonly meshCount: number;
  readonly triangleCount: number;
  readonly materialCount: number;
  readonly boneCount: number;
  readonly skeletonOnly: boolean;
  readonly missingTextures: boolean;
  readonly animations: readonly {
    readonly index: number;
    readonly name: string;
    readonly duration: number;
  }[];
  readonly dimensions: {
    readonly width: number;
    readonly height: number;
    readonly depth: number;
  };
}

export interface GlbViewer {
  readonly load: (bytes: ArrayBuffer, signal?: AbortSignal) => Promise<GlbModelStats>;
  readonly resize: (width: number, height: number, pixelRatio: number) => void;
  readonly resetCamera: () => void;
  readonly setWireframe: (enabled: boolean) => void;
  readonly setGridVisible: (visible: boolean) => void;
  readonly setTheme: (theme: GlbViewerTheme) => void;
  readonly setAnimation: (index: number | null) => void;
  readonly setPlaying: (playing: boolean) => void;
  readonly setVisibility: (visible: boolean) => void;
  readonly dispose: () => void;
}

async function loadDraco() {
  if (typeof WebAssembly === "undefined") throw new GlbLoadError({ code: "decoder-unavailable" });
  const [{ DRACOLoader }, wrapper, wasm] = await Promise.all([
    import("three/addons/loaders/DRACOLoader.js"),
    import("three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js?url"),
    import("three/examples/jsm/libs/draco/gltf/draco_decoder.wasm?url"),
  ]);
  const decoder = new DRACOLoader().setDecoderPath({ js: wrapper.default, wasm: wasm.default });
  try {
    // Three's preload returns the loader. Wait for its worker URL even if
    // a malformed asset declares Draco but never submits a decode task.
    decoder.preload();
    if ("decoderPending" in decoder) await decoder.decoderPending;
    return decoder;
  } catch (cause) {
    decoder.dispose();
    throw cause;
  }
}

async function parseGlb(bytes: ArrayBuffer, signal: AbortSignal) {
  const header = inspectGlbHeader(bytes);
  if (header.extensionsRequired.includes("KHR_texture_basisu")) {
    throw new GlbLoadError({ code: "unsupported-ktx2" });
  }
  const manager = new LoadingManager().setURLModifier((url) => {
    if (!/^(?:blob|data):/i.test(url))
      throw new GlbLoadError({ code: "external-resource-blocked" });
    return url;
  });
  const loader = new GLTFLoader(manager);
  try {
    if (header.usesMeshopt) {
      const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js");
      loader.setMeshoptDecoder(MeshoptDecoder);
    }
    if (header.usesDraco) loader.setDRACOLoader(await loadDraco());
  } catch (cause) {
    throw new GlbLoadError({ code: "decoder-unavailable", cause });
  }

  const cancelled = Promise.withResolvers<never>();
  const abort = () => {
    manager.abort();
    cancelled.reject(signal.reason);
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    // Terminating a Draco worker does not settle its outstanding parse.
    const parsed = loader.parseAsync(bytes, "").then((gltf) => {
      if (signal.aborted) {
        disposeModelResources(...gltf.scenes);
        signal.throwIfAborted();
      }
      return gltf;
    });
    return await Promise.race([parsed, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
    loader.dracoLoader?.dispose();
  }
}

function isPrimitive(node: Object3D) {
  return node instanceof Mesh || node instanceof Line || node instanceof Points;
}

function releaseResources(roots: readonly Object3D[], mode: "dispose" | "context-lost") {
  const geometries = new Set<Mesh["geometry"]>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const images = new Set<ImageBitmap>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  for (const root of roots) {
    root.traverse((node) => {
      if (!isPrimitive(node)) return;
      geometries.add(node.geometry);
      if (node instanceof InstancedMesh) {
        const morphTexture = node.morphTexture;
        node.dispose();
        if (mode === "context-lost") node.morphTexture = morphTexture;
      }
      if (node instanceof SkinnedMesh && node.skeleton) skeletons.add(node.skeleton);
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        materials.add(material);
      }
    });
  }
  for (const skeleton of skeletons) skeleton.dispose();
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) {
    if (
      mode === "dispose" &&
      typeof ImageBitmap !== "undefined" &&
      texture.image instanceof ImageBitmap
    ) {
      images.add(texture.image);
    }
    texture.dispose();
  }
  for (const image of images) image.close();
}

export function disposeModelResources(...roots: Object3D[]) {
  releaseResources(roots, "dispose");
}

function prepareModel({ scene: root, scenes, animations, missingTextures }: ParsedModel) {
  let meshCount = 0;
  let triangleCount = 0;
  const materials = new Map<Material, boolean | undefined>();
  root.traverse((node) => {
    if (!isPrimitive(node)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      const wireframe = "wireframe" in material ? material.wireframe : undefined;
      materials.set(material, typeof wireframe === "boolean" ? wireframe : undefined);
    }
    if (node instanceof Mesh) {
      meshCount++;
      const count =
        node.geometry.index?.count ?? node.geometry.getAttribute("position")?.count ?? 0;
      triangleCount += Math.floor(count / 3) * (node instanceof InstancedMesh ? node.count : 1);
    }
  });
  const bones = collectBones(root);

  const geometryBounds = new Box3().setFromObject(root);
  const geometrySize = geometryBounds.getSize(new Vector3());
  const geometryRadius = geometrySize.length() / 2;

  let bounds = geometryBounds;
  let size = geometrySize;
  let radius = geometryRadius;
  let skeletonOnly = false;
  let skeletonVisual: SkeletonVisual | null = null;

  if (!(geometryRadius > 0 && Number.isFinite(geometryRadius))) {
    const skeletonBounds = measureSkeletonBounds(root, bones, animations);
    if (!skeletonBounds) throw new GlbLoadError({ code: "invalid-glb" });
    bounds = skeletonBounds;
    size = bounds.getSize(new Vector3());
    radius = size.length() / 2;
    skeletonOnly = true;
  }

  // Keep centering on a non-animated wrapper so clips targeting `root` cannot overwrite it.
  const container = new Group();
  container.add(root);
  container.position.sub(bounds.getCenter(new Vector3()));
  container.updateMatrixWorld(true);

  if (skeletonOnly) {
    skeletonVisual = createSkeletonVisual(root, bones, radius);
  }

  const mixer = new AnimationMixer(root);

  const stats: GlbModelStats = {
    meshCount,
    triangleCount,
    materialCount: materials.size,
    boneCount: bones.length,
    skeletonOnly,
    missingTextures: missingTextures === true,
    animations: animations.map(({ name, duration }, index) => ({ index, name, duration })),
    dimensions: { width: size.x, height: size.y, depth: size.z },
  };
  return {
    container,
    radius,
    stats,
    mixer,
    select(index: number | null) {
      mixer.stopAllAction();
      const clip = index === null ? undefined : animations[index];
      if (!clip) {
        skeletonVisual?.sync();
        return false;
      }
      mixer.clipAction(clip).reset().play();
      mixer.update(0);
      skeletonVisual?.sync();
      return clip.duration > 0;
    },
    syncVisuals() {
      skeletonVisual?.sync();
    },
    setTheme(theme: GlbViewerTheme) {
      skeletonVisual?.setTheme(theme);
    },
    setWireframe(enabled: boolean) {
      for (const [material, original] of materials) {
        if (original !== undefined && "wireframe" in material)
          material.wireframe = enabled || original;
      }
    },
    dispose() {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      root.removeFromParent();
      container.removeFromParent();
      disposeModelResources(...scenes);
    },
  };
}

function studioEnvironment(renderer: WebGLRenderer) {
  const room = new RoomEnvironment();
  const generator = new PMREMGenerator(renderer);
  try {
    return generator.fromScene(room, 0.04);
  } finally {
    generator.dispose();
    room.traverse((node) => {
      if (node instanceof InstancedMesh) node.dispose();
    });
    room.dispose();
  }
}

function frameDistance(radius: number, camera: PerspectiveCamera) {
  const halfFov = (camera.fov * Math.PI) / 360;
  const limitingAngle = Math.atan(Math.tan(halfFov) * Math.min(camera.aspect, 1));
  return (radius * 1.1) / Math.sin(limitingAngle);
}

function createRenderer(canvas: HTMLCanvasElement) {
  const renderer = new WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  return {
    createEnvironment: () => studioEnvironment(renderer),
    setDrawingBufferSize: (width: number, height: number, pixelRatio: number) =>
      renderer.setDrawingBufferSize(width, height, pixelRatio),
    render: (scene: Scene, camera: PerspectiveCamera) => renderer.render(scene, camera),
    dispose() {
      renderer.dispose();
      // Free the WebGL context on real unmounts without breaking StrictMode same-canvas remounts.
      if (!canvas.isConnected) renderer.forceContextLoss();
    },
  };
}

export type GlbRenderer = ReturnType<typeof createRenderer>;

export function createGlbViewer(
  options: GlbViewerOptions,
  renderer: GlbRenderer = createRenderer(options.canvas),
): GlbViewer {
  const { canvas } = options;
  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1);
  camera.position.z = 3;
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  const key = new DirectionalLight(0xfff7eb, 1.6);
  key.position.set(4, 6, 4);
  const fill = new DirectionalLight(0xd8e6ff, 0.7);
  fill.position.set(-4, 2, -3);
  const grid = new GridHelper(5, 20, 0xffffff, 0xc0c0c0);
  grid.material.transparent = true;
  grid.material.opacity = 0.32;
  grid.material.depthWrite = false;
  grid.visible = false;
  scene.add(key, fill, new HemisphereLight(0xffffff, 0xb7bdce, 0.25), grid);

  let model: ReturnType<typeof prepareModel> | null = null;
  let loading: AbortController | null = null;
  let environment: WebGLRenderTarget | null = null;
  let viewport = { width: 0, height: 0, pixelRatio: 1 };
  let drawingBuffer: typeof viewport | null = null;
  let currentTheme: GlbViewerTheme = options.theme ?? "dark";
  let wireframe = false;
  let playing = false;
  let hasAnimation = false;
  let lastTick: number | null = null;
  let visible = true;
  let lost = false;
  let disposed = false;
  let dirty = false;
  let scheduler: ReturnType<typeof createRenderScheduler> | null = null;

  function stopFrames() {
    scheduler?.dispose();
    scheduler = null;
    lastTick = null;
  }

  function requestFrame() {
    if (disposed || lost || !visible || !viewport.width || !viewport.height) return;
    scheduler ??= createRenderScheduler(render);
    scheduler.invalidate();
  }

  function invalidate() {
    dirty = true;
    requestFrame();
  }

  function render() {
    dirty = false;
    if (drawingBuffer !== viewport) {
      renderer.setDrawingBufferSize(viewport.width, viewport.height, viewport.pixelRatio);
      drawingBuffer = viewport;
    }
    // Damping emits another change event only while the camera is moving.
    controls.update();
    if (model) {
      if (!environment) {
        environment = renderer.createEnvironment();
        scene.environment = environment.texture;
      }
      const distance = camera.position.length();
      camera.near = Math.max(model.radius * 0.001, distance - model.radius * 4);
      camera.far = distance + model.radius * 8;
      camera.updateProjectionMatrix();
      if (playing && hasAnimation) {
        const now = performance.now();
        if (lastTick !== null) {
          model.mixer.update(Math.min((now - lastTick) / 1000, 0.1));
          model.syncVisuals();
        }
        lastTick = now;
      }
    }
    renderer.render(scene, camera);
    if (playing && hasAnimation) requestFrame();
  }

  function resetCamera() {
    if (!model) return;
    controls.enableDamping = false;
    controls.update();
    const distance = frameDistance(model.radius, camera);
    controls.minDistance = model.radius * 0.05;
    controls.maxDistance = Math.max(model.radius * 20, distance * 3);
    controls.target.setScalar(0);
    camera.position.set(0.8, 0.55, 1.4).setLength(distance);
    controls.update();
    controls.enableDamping = true;
    invalidate();
  }

  function setTheme(theme: GlbViewerTheme) {
    currentTheme = theme;
    const dark = theme === "dark";
    grid.material.color.setHex(dark ? 0xa6adc0 : 0x667085);
    model?.setTheme(theme);
    invalidate();
  }

  function setAnimation(index: number | null) {
    hasAnimation = model?.select(index) ?? false;
    lastTick = null;
    invalidate();
  }

  function contextLost(event: Event) {
    event.preventDefault();
    lost = true;
    stopFrames();
    // Drop Three's disposal listeners for the old context before it replaces
    // the GPU caches. Keep the decoded image sources for the next upload.
    releaseResources([scene], "context-lost");
    scene.environment = null;
    environment?.dispose();
    environment = null;
    options.onContextLost?.();
  }

  function contextRestored() {
    lost = false;
    drawingBuffer = null;
    invalidate();
    options.onContextRestored?.();
  }

  controls.addEventListener("change", invalidate);
  canvas.addEventListener("webglcontextlost", contextLost);
  canvas.addEventListener("webglcontextrestored", contextRestored);
  setTheme(options.theme ?? "dark");

  const parseModel = options.parse ?? parseGlb;

  return {
    async load(bytes, signal) {
      signal?.throwIfAborted();
      if (disposed) throw new DOMException("Viewer disposed", "AbortError");
      loading?.abort();
      const request = new AbortController();
      loading = request;
      const active = signal ? AbortSignal.any([request.signal, signal]) : request.signal;
      let parsed: ParsedModel | undefined;
      try {
        parsed = await parseModel(bytes, active);
        active.throwIfAborted();
        const next = prepareModel(parsed);
        next.setWireframe(wireframe);
        next.setTheme(currentTheme);
        const animated = next.select(0);
        model?.dispose();
        model = next;
        scene.add(next.container);
        grid.position.y = -next.stats.dimensions.height / 2;
        grid.scale.setScalar(next.radius);
        hasAnimation = animated;
        playing = false;
        lastTick = null;
        resetCamera();
        return next.stats;
      } catch (cause) {
        if (parsed) disposeModelResources(...parsed.scenes);
        active.throwIfAborted();
        if (isGlbLoadError(cause) || options.parse) throw cause;
        throw new GlbLoadError({ code: "invalid-glb", cause });
      } finally {
        if (loading === request) loading = null;
      }
    },
    resize(width, height, pixelRatio) {
      if (disposed || ![width, height, pixelRatio].every(Number.isFinite)) return;
      const ratio = Math.min(2, Math.max(1, pixelRatio));
      if (width <= 0 || height <= 0) {
        viewport = { width: 0, height: 0, pixelRatio: ratio };
        stopFrames();
        return;
      }
      if (width === viewport.width && height === viewport.height && ratio === viewport.pixelRatio)
        return;
      viewport = { width, height, pixelRatio: ratio };
      const oldDistance = frameDistance(1, camera);
      camera.aspect = width / height;
      if (model) {
        const distance = frameDistance(1, camera);
        controls.maxDistance = model.radius * Math.max(20, distance * 3);
        camera.position
          .sub(controls.target)
          .multiplyScalar(distance / oldDistance)
          .add(controls.target);
      }
      camera.updateProjectionMatrix();
      invalidate();
    },
    resetCamera,
    setWireframe(enabled) {
      if (enabled === wireframe) return;
      wireframe = enabled;
      model?.setWireframe(enabled);
      invalidate();
    },
    setGridVisible(visible) {
      if (visible === grid.visible) return;
      grid.visible = visible;
      invalidate();
    },
    setTheme,
    setAnimation,
    setPlaying(next) {
      if (playing === next) return;
      playing = next;
      lastTick = null;
      if (playing && hasAnimation) requestFrame();
      else if (!dirty) stopFrames();
    },
    setVisibility(next) {
      if (visible === next) return;
      visible = next;
      if (visible) invalidate();
      else stopFrames();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      loading?.abort();
      stopFrames();
      canvas.removeEventListener("webglcontextlost", contextLost);
      canvas.removeEventListener("webglcontextrestored", contextRestored);
      controls.removeEventListener("change", invalidate);
      controls.dispose();
      model?.dispose();
      model = null;
      grid.dispose();
      scene.environment = null;
      environment?.dispose();
      renderer.dispose();
    },
  };
}
