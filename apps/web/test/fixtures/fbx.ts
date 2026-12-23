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
