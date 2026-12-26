import {
  AnimationMixer,
  Bone,
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
  type AnimationClip,
  type Object3D,
} from "three";
import type { GlbViewerTheme } from "./glbViewer.ts";

export interface SkeletonVisual {
  readonly group: Group;
  readonly sync: () => void;
  readonly setTheme: (theme: GlbViewerTheme) => void;
}

const PALETTES = {
  dark: {
    parent: new Color("#7dd3fc"),
    child: new Color("#cbd5e1"),
    joint: new Color("#bae6fd"),
  },
  light: {
    parent: new Color("#2563eb"),
    child: new Color("#64748b"),
    joint: new Color("#1d4ed8"),
  },
} as const;

const MIN_JOINT_RADIUS_FACTOR = 0.0025;
const MAX_JOINT_RADIUS_FACTOR = 0.01;
const FALLBACK_JOINT_RADIUS_FACTOR = 0.008;
const LINK_JOINT_RADIUS_FACTOR = 0.1;
const LEAF_JOINT_RADIUS_SCALE = 0.45;
const POSITIVE_LINK_EPSILON_FACTOR = 1e-5;

const PROBE_TIME_FRACTIONS = [0.25, 0.5, 0.75, 1] as const;

export function collectBones(root: Object3D): Bone[] {
  const bones: Bone[] = [];
  root.traverse((node) => {
    if (node instanceof Bone) bones.push(node);
  });
  return bones;
}

function measureBoneBounds(bones: readonly Bone[], root: Object3D): Box3 {
  root.updateWorldMatrix(true, true);
  const bounds = new Box3();
  const position = new Vector3();
  for (const bone of bones) {
    position.setFromMatrixPosition(bone.matrixWorld);
    bounds.expandByPoint(position);
  }
  return bounds;
}

function isValidBounds(bounds: Box3): boolean {
  if (bounds.isEmpty()) return false;
  const radius = bounds.getSize(new Vector3()).length() / 2;
  return radius > 0 && Number.isFinite(radius);
}

function probeClipAt(
  root: Object3D,
  bones: readonly Bone[],
  clip: AnimationClip,
  times: readonly number[],
): Box3 | null {
  const mixer = new AnimationMixer(root);
  try {
    const action = mixer.clipAction(clip).reset().play();
    for (const time of times) {
      action.time = 0;
      mixer.setTime(time);
      const bounds = measureBoneBounds(bones, root);
      if (isValidBounds(bounds)) return bounds;
    }
    return null;
  } finally {
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
    root.updateWorldMatrix(true, true);
  }
}

export function measureSkeletonBounds(
  root: Object3D,
  bones: readonly Bone[],
  animations: readonly AnimationClip[],
): Box3 | null {
  if (bones.length === 0) return null;

  const initialClip = animations[0];
  if (initialClip) {
    const initialBounds = probeClipAt(root, bones, initialClip, [0]);
    if (initialBounds) return initialBounds;
  }

  const bindBounds = measureBoneBounds(bones, root);
  if (isValidBounds(bindBounds)) return bindBounds;

  for (const clip of animations) {
    if (clip.duration <= 0) continue;
    const times = [
      ...(clip === initialClip ? [] : [0]),
      ...PROBE_TIME_FRACTIONS.map((fraction) => clip.duration * fraction),
    ];
    const animatedBounds = probeClipAt(root, bones, clip, times);
    if (animatedBounds) return animatedBounds;
  }

  return null;
}

export function hasRenderableSkeleton(
  root: Object3D,
  animations: readonly AnimationClip[],
): boolean {
  const bones = collectBones(root);
  if (bones.length === 0) return false;
  if (isValidBounds(measureBoneBounds(bones, root))) return true;
  return measureSkeletonBounds(root, bones, animations) !== null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function createSkeletonVisual(
  root: Object3D,
  bones: readonly Bone[],
  skeletonRadius: number,
): SkeletonVisual {
  const group = new Group();
  group.name = "SkeletonVisual";

  const boneIndices = new Map<Bone, number>();
  for (let index = 0; index < bones.length; index++) {
    boneIndices.set(bones[index]!, index);
  }

  const links: Array<readonly [parentIndex: number, childIndex: number]> = [];
  const hasBoneChild = new Uint8Array(bones.length);
  for (let childIndex = 0; childIndex < bones.length; childIndex++) {
    const parent = bones[childIndex]!.parent;
    if (!(parent instanceof Bone)) continue;
    const parentIndex = boneIndices.get(parent);
    if (parentIndex === undefined) continue;
    links.push([parentIndex, childIndex]);
    hasBoneChild[parentIndex] = 1;
  }

  let linkGeometry: BufferGeometry | null = null;
  let linkPositions: Float32Array | null = null;
  let linkPositionAttr: BufferAttribute | null = null;
  let linkColors: Float32Array | null = null;
  let linkColorAttr: BufferAttribute | null = null;

  if (links.length > 0) {
    linkGeometry = new BufferGeometry();
    linkPositions = new Float32Array(links.length * 6);
    linkPositionAttr = new BufferAttribute(linkPositions, 3);
    linkPositionAttr.setUsage(DynamicDrawUsage);
    linkColors = new Float32Array(links.length * 6);
    linkColorAttr = new BufferAttribute(linkColors, 3);
    linkGeometry.setAttribute("position", linkPositionAttr);
    linkGeometry.setAttribute("color", linkColorAttr);

    const linkMaterial = new LineBasicMaterial({
      vertexColors: true,
      depthTest: true,
    });
    const lines = new LineSegments(linkGeometry, linkMaterial);
    lines.frustumCulled = false;
    group.add(lines);
  }

  const jointGeometry = new IcosahedronGeometry(1, 1);
  const jointMaterial = new MeshStandardMaterial({
    roughness: 0.45,
    metalness: 0.1,
  });
  const joints = new InstancedMesh(jointGeometry, jointMaterial, bones.length);
  joints.frustumCulled = false;
  joints.instanceMatrix.setUsage(DynamicDrawUsage);
  group.add(joints);

  root.add(group);

  const invRoot = new Matrix4();
  const rootScale = new Vector3();
  const localMatrix = new Matrix4();
  const instanceMatrix = new Matrix4();
  const position = new Vector3();
  const scale = new Vector3();
  const identityRotation = new Quaternion();
  const worldPositions = new Float32Array(bones.length * 3);
  const localPositions = new Float32Array(bones.length * 3);
  const shortestLink = new Float32Array(bones.length);

  const minJointRadius = skeletonRadius * MIN_JOINT_RADIUS_FACTOR;
  const maxJointRadius = skeletonRadius * MAX_JOINT_RADIUS_FACTOR;
  const fallbackJointRadius = skeletonRadius * FALLBACK_JOINT_RADIUS_FACTOR;
  const positiveLinkEpsilon = skeletonRadius * POSITIVE_LINK_EPSILON_FACTOR;

  function setTheme(theme: GlbViewerTheme) {
    const palette = PALETTES[theme];
    jointMaterial.color.copy(palette.joint);
    if (linkColors && linkColorAttr) {
      for (let i = 0; i < links.length; i++) {
        const offset = i * 6;
        linkColors[offset] = palette.parent.r;
        linkColors[offset + 1] = palette.parent.g;
        linkColors[offset + 2] = palette.parent.b;
        linkColors[offset + 3] = palette.child.r;
        linkColors[offset + 4] = palette.child.g;
        linkColors[offset + 5] = palette.child.b;
      }
      linkColorAttr.needsUpdate = true;
    }
  }

  function sync() {
    root.updateWorldMatrix(true, true);
    invRoot.copy(root.matrixWorld).invert();
    rootScale.setFromMatrixScale(root.matrixWorld);
    const invScaleX = rootScale.x > 0 ? 1 / rootScale.x : 1;
    const invScaleY = rootScale.y > 0 ? 1 / rootScale.y : 1;
    const invScaleZ = rootScale.z > 0 ? 1 / rootScale.z : 1;

    for (let i = 0; i < bones.length; i++) {
      const bone = bones[i]!;
      const offset = i * 3;
      const worldElements = bone.matrixWorld.elements;
      worldPositions[offset] = worldElements[12]!;
      worldPositions[offset + 1] = worldElements[13]!;
      worldPositions[offset + 2] = worldElements[14]!;

      localMatrix.multiplyMatrices(invRoot, bone.matrixWorld);
      const localElements = localMatrix.elements;
      localPositions[offset] = localElements[12]!;
      localPositions[offset + 1] = localElements[13]!;
      localPositions[offset + 2] = localElements[14]!;

      shortestLink[i] = Infinity;
    }

    if (linkPositions && linkPositionAttr && linkGeometry) {
      for (let i = 0; i < links.length; i++) {
        const [parentIndex, childIndex] = links[i]!;
        const parentOffset = parentIndex * 3;
        const childOffset = childIndex * 3;
        const linkOffset = i * 6;

        linkPositions[linkOffset] = localPositions[parentOffset]!;
        linkPositions[linkOffset + 1] = localPositions[parentOffset + 1]!;
        linkPositions[linkOffset + 2] = localPositions[parentOffset + 2]!;
        linkPositions[linkOffset + 3] = localPositions[childOffset]!;
        linkPositions[linkOffset + 4] = localPositions[childOffset + 1]!;
        linkPositions[linkOffset + 5] = localPositions[childOffset + 2]!;

        const dx = worldPositions[childOffset]! - worldPositions[parentOffset]!;
        const dy = worldPositions[childOffset + 1]! - worldPositions[parentOffset + 1]!;
        const dz = worldPositions[childOffset + 2]! - worldPositions[parentOffset + 2]!;
        const length = Math.hypot(dx, dy, dz);
        if (length > positiveLinkEpsilon && Number.isFinite(length)) {
          if (length < shortestLink[parentIndex]!) shortestLink[parentIndex] = length;
          if (length < shortestLink[childIndex]!) shortestLink[childIndex] = length;
        }
      }
      linkPositionAttr.needsUpdate = true;
      linkGeometry.boundingBox = null;
      linkGeometry.boundingSphere = null;
    }

    for (let i = 0; i < bones.length; i++) {
      const offset = i * 3;
      const linkLength = shortestLink[i]!;
      let radius = Number.isFinite(linkLength)
        ? clamp(linkLength * LINK_JOINT_RADIUS_FACTOR, minJointRadius, maxJointRadius)
        : fallbackJointRadius;
      if (hasBoneChild[i] === 0) {
        radius *= LEAF_JOINT_RADIUS_SCALE;
      }
      position.set(
        localPositions[offset]!,
        localPositions[offset + 1]!,
        localPositions[offset + 2]!,
      );
      scale.set(radius * invScaleX, radius * invScaleY, radius * invScaleZ);
      instanceMatrix.compose(position, identityRotation, scale);
      joints.setMatrixAt(i, instanceMatrix);
    }
    joints.instanceMatrix.needsUpdate = true;
    joints.boundingBox = null;
    joints.boundingSphere = null;
  }

  setTheme("dark");
  sync();

  return { group, sync, setTheme };
}
