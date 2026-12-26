import { Bone, Light, Mesh, type Object3D } from "three";
import { expect, it, vi } from "vite-plus/test";

import { loadFbx } from "./fbxLoader.ts";

type Property = string | number | Uint8Array | readonly number[] | { readonly declares: number };
type FbxNode = readonly [name: string, properties: readonly Property[], ...FbxNode[]];

const TICKS_PER_SECOND = 46_186_158_000;

function join(...parts: ReadonlyArray<ArrayLike<number>>) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

const text = (value: string) => new TextEncoder().encode(value);
const uint32 = (...values: number[]) => new Uint8Array(new Uint32Array(values).buffer);
const float64 = (...values: number[]) => new Uint8Array(new Float64Array(values).buffer);

function encodeProperty(value: Property) {
  if (typeof value === "number") return join(text("D"), float64(value));
  if (typeof value === "string") return join(text("S"), uint32(text(value).length), text(value));
  if (value instanceof Uint8Array) return join(text("R"), uint32(value.length), value);
  if ("declares" in value) return join(text("d"), uint32(value.declares, 1, 0));
  return join(text("d"), uint32(value.length, 0, value.length * 8), float64(...value));
}

function binaryFbx(nodes: readonly FbxNode[], version = 7400) {
  const encodeNode = ([name, properties, ...children]: FbxNode, start: number): Uint8Array => {
    const values = join(...properties.map(encodeProperty));
    const parts: Uint8Array[] = [];
    let end = start + 13 + name.length + values.length;
    for (const child of children) {
      const part = encodeNode(child, end);
      parts.push(part);
      end += part.length;
    }
    const header = join(uint32(end, properties.length, values.length), [name.length], text(name));
    return join(header, values, ...parts);
  };
  let bytes = join(text("Kaydara FBX Binary  \0"), [0x1a, 0], uint32(version));
  for (const node of nodes) bytes = join(bytes, encodeNode(node, bytes.length));
  return join(bytes, new Uint8Array(192)).buffer;
}

function asciiFbx(nodes: readonly FbxNode[], version = 7400) {
  const lines = ([name, properties, ...children]: FbxNode, indent: string): string => {
    const [first] = properties;
    if (Array.isArray(first))
      return `${indent}${name}: *${first.length} {\n${indent}\ta: ${first.join()}\n${indent}}`;
    const start = `${indent}${name}: ${properties.map((value) => JSON.stringify(value)).join()}`;
    if (properties.length === 1 || name === "C" || name === "P") return start;
    return [
      `${start} {`,
      ...children.map((child) => lines(child, `${indent}\t`)),
      `${indent}}`,
    ].join("\n");
  };
  const header = `; FBX 7.4.0 project file\nFBXHeaderExtension:  {\n\tFBXVersion: ${version}\n}`;
  return text([header, ...nodes.map((node) => lines(node, ""))].join("\n")).buffer;
}

const TRIANGLE: readonly FbxNode[] = [
  [
    "Geometry",
    [10, "Triangle", "Mesh"],
    ["Vertices", [[0, 0, 0, 2, 0, 0, 0, 4, 6]]],
    ["PolygonVertexIndex", [[0, 1, -3]]],
  ],
  ["Model", [20, "Body", "Mesh"]],
];
const LAMP: readonly FbxNode[] = [
  ["NodeAttribute", [30, "Lamp", "Light"]],
  ["Model", [31, "Lamp", "Light"]],
];

function boneNodes(
  attrId: number,
  modelId: number,
  name: string,
  translation: readonly [number, number, number],
): readonly FbxNode[] {
  return [
    ["NodeAttribute", [attrId, name, "LimbNode"], ["TypeFlags", ["Skeleton"]]],
    [
      "Model",
      [modelId, name, "LimbNode"],
      ["Properties70", [], ["P", ["Lcl Translation", "Lcl Translation", "", "A", ...translation]]],
    ],
  ];
}

const SKELETON: readonly FbxNode[] = [
  ...boneNodes(10, 11, "Root", [0, 0, 0]),
  ...boneNodes(20, 21, "Tip", [0, 2, 0]),
];

const SINGLE_BONE: readonly FbxNode[] = boneNodes(10, 11, "Root", [0, 0, 0]);

function document(
  objects: readonly FbxNode[],
  connections: ReadonlyArray<readonly [child: number, parent: number, relationship?: string]>,
): readonly FbxNode[] {
  return [
    ["Objects", [], ...objects],
    [
      "Connections",
      [],
      ...connections.map(([child, parent, relationship]): FbxNode => [
        "C",
        [relationship ? "OP" : "OO", child, parent, ...(relationship ? [relationship] : [])],
      ]),
    ],
  ];
}

const triangle = document(TRIANGLE, [
  [20, 0],
  [10, 20],
]);

function descendants(scene: Object3D) {
  const nodes: Object3D[] = [];
  scene.traverse((node) => nodes.push(node));
  return nodes;
}

// FBXLoader adds a key for every 180 degrees between two rotation keys.
// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- CPU-bound: FBXLoader really expands past the 128 MiB limit, 3 to 5 s on a loaded CI runner.
it(
  "rejects a tiny file whose rotation keys expand past the size limit",
  { timeout: 20_000 },
  async () => {
    const times: FbxNode = ["KeyTime", [[0, TICKS_PER_SECOND]]];
    const curve = (id: number, end: number): FbxNode => [
      "AnimationCurve",
      [id, "", ""],
      times,
      ["KeyValueFloat", [[0, end]]],
    ];
    const file = binaryFbx(
      document(
        [
          ...TRIANGLE,
          ["AnimationStack", [40, "Spin", ""]],
          ["AnimationLayer", [41, "Base", ""]],
          ["AnimationCurveNode", [42, "R", ""]],
          curve(43, 180 * 7_000_000),
          curve(44, 0),
          curve(45, 0),
        ],
        [
          [20, 0],
          [10, 20],
          [41, 40],
          [42, 41],
          [42, 20, "Lcl Rotation"],
          [43, 42, "d|X"],
          [44, 42, "d|Y"],
          [45, 42, "d|Z"],
        ],
      ),
    );

    expect(file.byteLength).toBeLessThan(2_000);
    await expect(loadFbx(file)).rejects.toMatchObject({ code: "fbx-too-large-expanded" });
  },
);

// FBXLoader samples characters at triangular offsets and rejects a file that has an "n" at 105.
it("loads an ASCII file whose text happens to match FBXLoader's binary signature check", async () => {
  const comment = text(`; ${"n".repeat(200)}\n`);
  const { scene } = await loadFbx(join(comment, new Uint8Array(asciiFbx(triangle))).buffer);

  expect(descendants(scene).filter((node) => node instanceof Mesh)).toHaveLength(1);
});

it.each([
  ["binary", binaryFbx],
  ["ASCII", asciiFbx],
])(
  "loads %s geometry and its clips, without the file's lights or empty clips",
  async (_, encode) => {
    const { scene, animations, missingTextures } = await loadFbx(
      encode(
        document(
          [
            ...TRIANGLE,
            ...LAMP,
            ["AnimationStack", [40, "Wave", ""]],
            ["AnimationStack", [41, "Take 001", ""]],
            ["AnimationLayer", [42, "Base", ""]],
            ["AnimationLayer", [43, "Empty", ""]],
            ["AnimationCurveNode", [44, "T", ""]],
            [
              "AnimationCurve",
              [45, "", ""],
              ["KeyTime", [[0, 2 * TICKS_PER_SECOND]]],
              ["KeyValueFloat", [[0, 5]]],
            ],
          ],
          [
            [31, 0],
            [30, 31],
            [20, 31],
            [10, 20],
            [42, 40],
            [43, 41],
            [44, 42],
            [44, 20, "Lcl Translation"],
            [45, 44, "d|X"],
          ],
        ),
      ),
    );

    const nodes = descendants(scene);
    const meshes = nodes.filter((node) => node instanceof Mesh);
    expect(meshes.map((mesh) => mesh.geometry.getAttribute("position").count)).toEqual([3]);
    // The mesh stays under the lamp's place in the tree.
    expect(meshes[0]?.parent?.name).toBe("Lamp");
    expect(nodes.some((node) => node instanceof Light)).toBe(false);
    expect(animations.map(({ name, duration }) => [name, duration])).toEqual([["Wave", 2]]);
    expect(missingTextures).toBe(false);
  },
);

it.each([
  ["binary", binaryFbx],
  ["ASCII", asciiFbx],
])("loads %s skeleton-only animated FBX without meshes", async (_, encode) => {
  const { scene, animations, missingTextures } = await loadFbx(
    encode(
      document(
        [
          ...SKELETON,
          ["AnimationStack", [40, "Wave", ""]],
          ["AnimationStack", [41, "Take 001", ""]],
          ["AnimationLayer", [42, "Base", ""]],
          ["AnimationLayer", [43, "Empty", ""]],
          ["AnimationCurveNode", [44, "T", ""]],
          [
            "AnimationCurve",
            [45, "", ""],
            ["KeyTime", [[0, 2 * TICKS_PER_SECOND]]],
            ["KeyValueFloat", [[0, 5]]],
          ],
        ],
        [
          [11, 0],
          [10, 11],
          [21, 11],
          [20, 21],
          [42, 40],
          [43, 41],
          [44, 42],
          [44, 21, "Lcl Translation"],
          [45, 44, "d|X"],
        ],
      ),
    ),
  );

  const nodes = descendants(scene);
  expect(nodes.filter((node) => node instanceof Mesh)).toHaveLength(0);
  expect(nodes.filter((node) => node instanceof Bone)).toHaveLength(2);
  expect(animations.map(({ name, duration }) => [name, duration])).toEqual([["Wave", 2]]);
  expect(missingTextures).toBe(false);
});

it("loads a collapsed-bind-pose skeleton when its clip separates bones after t = 0 and restores bind pose", async () => {
  const collapsedSkeleton: readonly FbxNode[] = [
    ...boneNodes(10, 11, "Root", [0, 0, 0]),
    ...boneNodes(20, 21, "Tip", [0, 0, 0]),
    ["AnimationStack", [40, "Pose", ""]],
    ["AnimationLayer", [41, "Base", ""]],
    ["AnimationCurveNode", [42, "T", ""]],
    [
      "AnimationCurve",
      [43, "", ""],
      ["KeyTime", [[0, TICKS_PER_SECOND]]],
      ["KeyValueFloat", [[0, 5]]],
    ],
  ];
  const { scene, animations } = await loadFbx(
    binaryFbx(
      document(collapsedSkeleton, [
        [11, 0],
        [10, 11],
        [21, 11],
        [20, 21],
        [41, 40],
        [42, 41],
        [42, 21, "Lcl Translation"],
        [43, 42, "d|Y"],
      ]),
    ),
  );

  const tip = scene.getObjectByName("Tip");
  expect(tip).toBeInstanceOf(Bone);
  expect(tip?.position.toArray()).toEqual([0, 0, 0]);
  expect(animations).toHaveLength(1);
});

it.each([
  ["an old binary version", binaryFbx(triangle, 6100), "fbx-unsupported-version"],
  ["an old ASCII version", asciiFbx(triangle, 6100), "fbx-unsupported-version"],
  ["other text", text("not a model").buffer, "fbx-invalid"],
  ["a truncated file", binaryFbx(triangle).slice(0, 200), "fbx-invalid"],
  [
    "only lights",
    binaryFbx(
      document(LAMP, [
        [31, 0],
        [30, 31],
      ]),
    ),
    "fbx-empty",
  ],
  [
    "a degenerate single bone at the origin",
    binaryFbx(
      document(SINGLE_BONE, [
        [11, 0],
        [10, 11],
      ]),
    ),
    "fbx-empty",
  ],
  [
    "a small file that declares gigabytes",
    binaryFbx([
      ["Objects", [], ["Geometry", [10, "", "Mesh"], ["Vertices", [{ declares: 2 ** 31 }]]]],
    ]),
    "fbx-too-large-expanded",
  ],
])("rejects %s", async (_, bytes, code) => {
  await expect(loadFbx(bytes)).rejects.toMatchObject({ code });
});

it.each([
  [
    "a loaded file",
    [
      [20, 0],
      [10, 20],
    ] as const,
    true,
  ],
  ["a file that fails after its images are read", [[1, 2]] as const, false],
])("releases every image URL of %s", async (_, connections, loads) => {
  using create = vi.spyOn(URL, "createObjectURL");
  using revoke = vi.spyOn(URL, "revokeObjectURL");
  const image: FbxNode = [
    "Video",
    [50, "Skin", "Clip"],
    ["RelativeFilename", ["skin.png"]],
    ["Content", [new Uint8Array([1, 2, 3])]],
  ];
  const settled = await loadFbx(binaryFbx(document([image, ...TRIANGLE], connections))).then(
    () => true,
    () => false,
  );
  expect(settled).toBe(loads);
  expect(create).toHaveBeenCalledOnce();
  expect(revoke.mock.calls).toEqual(create.mock.results.map(({ value }) => [value]));
  expect(URL.createObjectURL).toBe(create);
});
