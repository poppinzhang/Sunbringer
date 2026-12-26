export interface FbxFixtureImage {
  readonly fileName: string;
  readonly base64?: string;
}

// FBXLoader reads an ASCII file's nesting from its tabs.
const block = (header: string, lines: readonly string[]) =>
  [
    `${header} {`,
    ...lines.flatMap((line) => line.split("\n")).map((line) => `\t${line}`),
    "}",
  ].join("\n");
const node = (type: string, id: number, name: string, kind: string, ...lines: string[]) =>
  block(`${type}: ${id}, "${type}::${name}", "${kind}"`, lines);
const array = (name: string, values: readonly number[]) =>
  block(`${name}: *${values.length}`, [`a: ${values.join()}`]);
const fbx = (objects: readonly string[], connections: readonly string[]) =>
  [
    "; FBX 7.4.0 project file",
    block("FBXHeaderExtension: ", ["FBXVersion: 7400"]),
    block("Objects: ", objects),
    block(
      "Connections: ",
      connections.map((connection) => `C: ${connection}`),
    ),
    "",
  ].join("\n");

/** An ASCII FBX triangle for each image, or one plain triangle. */
export function asciiFbx(images: readonly FbxFixtureImage[] = []) {
  const objects: string[] = [];
  const connections: string[] = [];
  for (const [index, image] of [...images, ...(images.length === 0 ? [null] : [])].entries()) {
    const id = (index + 1) * 10;
    objects.push(
      node(
        "Geometry",
        id,
        "Triangle",
        "Mesh",
        array("Vertices", [0, 0, 0, 2, 0, 0, 0, 4, 6]),
        array("PolygonVertexIndex", [0, 1, -3]),
      ),
      node("Model", id + 1, "Body", "Mesh"),
    );
    connections.push(`"OO",${id + 1},0`, `"OO",${id},${id + 1}`);
    if (!image) continue;
    objects.push(
      node("Material", id + 2, "Paint", "", 'ShadingModel: "phong"'),
      node("Texture", id + 3, "Paint", "", `FileName: "${image.fileName}"`),
      node(
        "Video",
        id + 4,
        "Paint",
        "Clip",
        `RelativeFilename: "${image.fileName}"`,
        ...(image.base64 ? ["Content: ,", `"${image.base64}"`] : []),
      ),
    );
    connections.push(
      `"OO",${id + 2},${id + 1}`,
      `"OP",${id + 3},${id + 2}, "DiffuseColor"`,
      `"OO",${id + 4},${id + 3}`,
    );
  }
  return fbx(objects, connections);
}

/** An ASCII FBX skeleton with three bones and an animation clip, without any meshes. */
export function asciiSkeletonFbx() {
  const ticksPerSecond = 46_186_158_000;
  const bone = (
    attrId: number,
    modelId: number,
    name: string,
    translation: readonly [number, number, number],
  ) => [
    node("NodeAttribute", attrId, name, "LimbNode", 'TypeFlags: "Skeleton"'),
    node(
      "Model",
      modelId,
      name,
      "LimbNode",
      block("Properties70: ", [
        `P: "Lcl Translation", "Lcl Translation", "", "A",${translation.join()}`,
      ]),
    ),
  ];
  return fbx(
    [
      ...bone(10, 11, "Root", [0, 0, 0]),
      ...bone(20, 21, "Spine", [0, 2, 0]),
      ...bone(30, 31, "Tip", [0, 2, 0]),
      node("AnimationStack", 40, "Wave", ""),
      node("AnimationLayer", 41, "Base", ""),
      node("AnimationCurveNode", 42, "T", ""),
      node(
        "AnimationCurve",
        43,
        "",
        "",
        array("KeyTime", [0, ticksPerSecond]),
        array("KeyValueFloat", [0, 2]),
      ),
    ],
    [
      '"OO",11,0',
      '"OO",10,11',
      '"OO",21,11',
      '"OO",20,21',
      '"OO",31,21',
      '"OO",30,31',
      '"OO",41,40',
      '"OO",42,41',
      '"OP",42,31, "Lcl Translation"',
      '"OP",43,42, "d|X"',
    ],
  );
}

/** The curve's order makes FBXLoader's synchronous parse run for longer than anyone would wait. */
export const HANGING_FBX = fbx(
  [
    node(
      "Geometry",
      10,
      "Curve",
      "NurbsCurve",
      "Order: 2147483649",
      'Form: "Open"',
      array("Points", [0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1]),
      array("KnotVector", [0, 0, 0, 0, 1, 1, 1, 1]),
    ),
    node("Model", 11, "Curve", "NurbsCurve"),
  ],
  ['"OO",11,0', '"OO",10,11'],
);
