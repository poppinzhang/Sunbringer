// oxlint-disable effecttsgo/node-builtin-import -- a plain test that reads and re-encodes one binary fixture.
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { bytesSource, listDiskImage } from "./diskImage";

// `hdiutil create -fs HFS+ -format UDZO`: Demo.app, an Applications symlink and a dot folder.
const fixture = new Uint8Array(
  NodeFS.readFileSync(new URL("../../../test/fixtures/disk-images/demo.dmg", import.meta.url)),
);

function withPlist(
  edit: (plist: string) => string,
  image: Uint8Array = fixture,
): Uint8Array<ArrayBuffer> {
  const trailer = image.subarray(image.length - 512);
  const trailerView = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const plistOffset = Number(trailerView.getBigUint64(216));
  const plistLength = Number(trailerView.getBigUint64(224));
  const plist = edit(
    new TextDecoder().decode(image.subarray(plistOffset, plistOffset + plistLength)),
  );
  const plistBytes = new TextEncoder().encode(plist);
  const copy = new Uint8Array(plistOffset + plistBytes.length + 512);
  copy.set(image.subarray(0, plistOffset), 0);
  copy.set(plistBytes, plistOffset);
  copy.set(trailer, plistOffset + plistBytes.length);
  new DataView(copy.buffer, plistOffset + plistBytes.length, 512).setBigUint64(
    224,
    BigInt(plistBytes.length),
  );
  return copy;
}

const withPartitionName = (name: string) =>
  withPlist((plist) => plist.replaceAll("disk image (Apple_HFS : 4)", name));

/** A 4-sector partition stored as one bzip2 chunk, which the reader does not decompress. */
function bzip2BlockTable(): string {
  const table = new Uint8Array(204 + 2 * 40);
  const view = new DataView(table.buffer);
  table.set(new TextEncoder().encode("mish"), 0);
  view.setUint32(200, 2);
  view.setUint32(204, 0x80000006);
  view.setBigUint64(204 + 16, 4n);
  view.setBigUint64(204 + 32, 16n);
  view.setUint32(244, 0xffffffff);
  return btoa(String.fromCharCode(...table));
}

/** The fixture's HFS+ volume stored as one raw chunk per sector, so most reads span many chunks. */
function sectorChunkedFixture() {
  const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.length);
  const plistOffset = Number(view.getBigUint64(fixture.length - 512 + 216));
  const plistLength = Number(view.getBigUint64(fixture.length - 512 + 224));
  const plist = new TextDecoder().decode(fixture.subarray(plistOffset, plistOffset + plistLength));
  const encoded = /\(Apple_HFS : \d+\)<\/string>\s*<key>Data<\/key>\s*<data>([^<]*)</.exec(
    plist,
  )![1]!;
  const table = new DataView(new Uint8Array(NodeBuffer.Buffer.from(encoded, "base64")).buffer);
  const sectors = Number(table.getBigUint64(16));
  const volume = new Uint8Array(sectors * 512);
  for (let at = 204; table.getUint32(at) !== 0xffffffff; at += 40) {
    if (table.getUint32(at) !== 0x80000005) continue;
    const offset = Number(table.getBigUint64(24) + table.getBigUint64(at + 24));
    const inflated = NodeZlib.inflateSync(
      fixture.subarray(offset, offset + Number(table.getBigUint64(at + 32))),
    );
    volume.set(inflated, Number(table.getBigUint64(at + 8)) * 512);
  }

  const mish = new Uint8Array(204 + (sectors + 1) * 40);
  const mishView = new DataView(mish.buffer);
  mish.set(new TextEncoder().encode("mish"));
  mishView.setUint32(200, sectors + 1);
  for (let sector = 0; sector <= sectors; sector++) {
    const at = 204 + sector * 40;
    const stored = sector < sectors;
    mishView.setUint32(at, stored ? 0x00000001 : 0xffffffff);
    mishView.setBigUint64(at + 8, BigInt(sector));
    mishView.setBigUint64(at + 16, stored ? 1n : 0n);
    mishView.setBigUint64(at + 24, BigInt(sector * 512));
    mishView.setBigUint64(at + 32, stored ? 512n : 0n);
  }
  const blkx = new TextEncoder().encode(
    `<plist><dict><key>blkx</key><array><dict><key>Data</key><data>${NodeBuffer.Buffer.from(mish).toString("base64")}</data><key>Name</key><string>disk image (Apple_HFS : 0)</string></dict></array></dict></plist>`,
  );
  const image = new Uint8Array(volume.length + blkx.length + 512);
  image.set(volume);
  image.set(blkx, volume.length);
  image.set(new TextEncoder().encode("koly"), image.length - 512);
  const trailer = new DataView(image.buffer, image.length - 512);
  trailer.setBigUint64(216, BigInt(volume.length));
  trailer.setBigUint64(224, BigInt(blkx.length));
  return image;
}

describe("listDiskImage", () => {
  it.each([
    ["a zlib UDIF image", fixture],
    ["an image stored as one raw chunk per sector", sectorChunkedFixture()],
  ])("lists an HFS+ volume from %s and reads its files", async (_, image) => {
    const listing = await listDiskImage(bytesSource(image));

    expect(listing.volume).toBe("Demo 1.0");
    expect(
      listing.entries
        .map(({ path, directory, link }) => ({ path, directory, link }))
        .toSorted((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([
      { path: ".background", directory: true, link: undefined },
      { path: ".background/readme.txt", directory: false, link: undefined },
      { path: "Applications", directory: false, link: "/Applications" },
      { path: "Demo.app", directory: true, link: undefined },
      { path: "Demo.app/Contents", directory: true, link: undefined },
      { path: "Demo.app/Contents/Info.plist", directory: false, link: undefined },
      { path: "Demo.app/Contents/MacOS", directory: true, link: undefined },
      { path: "Demo.app/Contents/MacOS/Demo", directory: false, link: undefined },
    ]);
    expect(
      new TextDecoder().decode(await listing.readFile("Demo.app/Contents/MacOS/Demo", 1024)),
    ).toBe("#!/bin/sh\necho demo\n");
  });

  it("skips partitions by their UDIF type, not their volume label", async () => {
    for (const name of [
      "ChatGPT 10 (Apple_HFS : 4)",
      "USB Driver (Apple_HFS : 4)",
      "Embrace 10 (Apple_HFS : 4)",
      "OS Patches (Apple_HFS : 4)",
      "Apple_APFS Guide (Apple_HFS : 4)",
      "DDM Backup",
      "GPT Backup",
      "MBR Archive",
      "Driver Disk",
      "OS Patches",
    ]) {
      const listing = await listDiskImage(bytesSource(withPartitionName(name)));
      expect(listing.volume).toBe("Demo 1.0");
    }
    for (const name of [
      "Protective Master Boot Record (MBR : 0)",
      "GPT Header (Primary GPT Header : 1)",
      "Driver Descriptor Map (DDM : -1)",
      "Macintosh (Apple_Driver43 : 2)",
      "Patch Partition (Apple_Patches : 3)",
    ]) {
      await expect(listDiskImage(bytesSource(withPartitionName(name)))).rejects.toMatchObject({
        code: "disk-image-unsupported",
      });
    }
    await expect(
      listDiskImage(bytesSource(withPartitionName("Container (Apple_APFS : 2)"))),
    ).rejects.toMatchObject({ code: "disk-image-apfs" });
  });

  it("keeps looking for a volume after a partition it cannot read", async () => {
    const withUnreadableFirst = (volumeName: string) =>
      withPlist((plist) =>
        plist
          .replaceAll("disk image (Apple_HFS : 4)", volumeName)
          .replace(
            /(<key>blkx<\/key>\s*<array>)/,
            `$1<dict><key>CFName</key><string>DDM</string><key>Data</key><data>${bzip2BlockTable()}</data></dict>`,
          ),
      );

    const listing = await listDiskImage(bytesSource(withUnreadableFirst("disk image")));
    expect(listing.volume).toBe("Demo 1.0");
    await expect(
      listDiskImage(bytesSource(withUnreadableFirst("free (Apple_Free : 4)"))),
    ).rejects.toMatchObject({ code: "disk-image-compression-unsupported" });
  });

  it("keeps looking for a volume after an empty one", async () => {
    // GPT image: an empty HFS+ volume, then demo.dmg's volume.
    const image = new Uint8Array(
      NodeFS.readFileSync(
        new URL("../../../test/fixtures/disk-images/empty-first-volume.dmg", import.meta.url),
      ),
    );
    const listing = await listDiskImage(bytesSource(image));
    expect(listing.volume).toBe("Demo 1.0");
    expect(listing.entries.map(({ path }) => path)).toContain("Demo.app/Contents/MacOS/Demo");
    await expect(
      listDiskImage(
        bytesSource(
          withPlist(
            (plist) => plist.replaceAll("Demo (Apple_HFS : 2)", "Demo (Apple_Free : 2)"),
            image,
          ),
        ),
      ),
    ).rejects.toMatchObject({
      code: "archive-empty",
    });
  });

  it("keeps looking for a volume after a catalog it cannot read", async () => {
    // empty-first-volume.dmg with one volume's catalog B-tree node size zeroed.
    const read = (name: string) =>
      new Uint8Array(
        NodeFS.readFileSync(new URL(`../../../test/fixtures/disk-images/${name}`, import.meta.url)),
      );
    const unreadableFirst = read("unreadable-first-catalog.dmg");
    const listing = await listDiskImage(bytesSource(unreadableFirst));
    expect(listing.volume).toBe("Demo 1.0");
    expect(listing.entries.map(({ path }) => path)).toContain("Demo.app/Contents/MacOS/Demo");
    await expect(
      listDiskImage(
        bytesSource(
          withPlist(
            (plist) => plist.replaceAll("Demo (Apple_HFS : 2)", "Demo (Apple_Free : 2)"),
            unreadableFirst,
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: "disk-image-damaged" });
    // An empty volume must not turn a damaged catalog into an empty image.
    await expect(
      listDiskImage(bytesSource(read("empty-volume-then-unreadable-catalog.dmg"))),
    ).rejects.toMatchObject({ code: "disk-image-damaged" });
  });
});
