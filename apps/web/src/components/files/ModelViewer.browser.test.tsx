import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import { base64Bytes } from "~/lib/base64";
import "~/index.css";

import { parseFbxModel } from "@t3tools/client-runtime/model/fbx-parser";
import { asciiFbx, asciiSkeletonFbx, HANGING_FBX } from "../../../test/fixtures/fbx";
import { render } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { ModelFilePreview } from "./ModelFilePreview";
import { MODEL_PREVIEW_MAX_BYTES } from "./ModelViewer";
// Preload the lazy source viewer so toggling to source does not pay its import inside vi.waitFor.
import "./ReadOnlySourcePreview";

function packGlb(document: object, binary: Uint8Array): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(document));
  const padded = Math.ceil(json.byteLength / 4) * 4;
  const bytes = new ArrayBuffer(28 + padded + binary.byteLength);
  new Uint32Array(bytes, 0, 5).set([0x46546c67, 2, bytes.byteLength, padded, 0x4e4f534a]);
  new Uint8Array(bytes, 20, padded).fill(0x20).set(json);
  new Uint32Array(bytes, 20 + padded, 2).set([binary.byteLength, 0x004e4942]);
  new Uint8Array(bytes, 28 + padded).set(binary);
  return bytes;
}

function createDracoGlb(): ArrayBuffer {
  const triangle = base64Bytes(
    "RFJBQ08CAgEAAAABAwEAAQIBAQAJAwAAAgABAQAPA1UVL60qAwRwgVBVAQAAIFVdVQMAAAAAAP8/AAAAAAAAAAAAAAAAAAAAAMBADg==",
  );
  const compression = "KHR_draco_mesh_compression";
  return packGlb(
    {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 1 },
              indices: 0,
              extensions: { [compression]: { bufferView: 0, attributes: { POSITION: 0 } } },
            },
          ],
        },
      ],
      buffers: [{ byteLength: triangle.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: triangle.byteLength }],
      accessors: [
        { componentType: 5123, count: 3, type: "SCALAR" },
        { componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [2, 4, 6] },
      ],
      extensionsUsed: [compression],
      extensionsRequired: [compression],
    },
    triangle,
  );
}

function createTestGlb(options: { readonly animations?: readonly string[] } = {}): ArrayBuffer {
  const values = new Float32Array([0, 0, 0, 2, 0, 0, 0, 4, 6, 0, 1, 1, 2, 3, 2, 2, 3]);
  const animations = (options.animations ?? []).map((name) => ({
    name,
    channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
    samplers: [{ input: 1, output: 2 }],
  }));
  return packGlb(
    {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "Triangle", mesh: 0 }],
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
      ...(animations.length > 0 ? { animations } : {}),
    },
    new Uint8Array(values.buffer),
  );
}

function modelObjectUrl(bytes: ArrayBuffer | Uint8Array<ArrayBuffer> | string) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "model/gltf-binary" }));
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

describe("ModelViewer and AttachmentFilePreview GLB support", () => {
  it("renders a real GLB inside AttachmentFilePreview with controls, stats, and keyboard shortcuts", async () => {
    const bytes = createTestGlb();
    const file = new Blob([bytes], { type: "model/gltf-binary" });
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <AttachmentFilePreview
          name="robot.glb"
          mimeType="model/gltf-binary"
          sizeBytes={bytes.byteLength}
          file={file}
        />
      </div>,
    );

    const canvas = screen.getByLabelText("3D model preview: robot.glb");
    await expect.element(canvas).toBeVisible();
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
    expect(screen.getByText("No preview for this file").query()).toBeNull();

    const wireframe = screen.getByRole("button", { name: "Wireframe" });
    const grid = screen.getByRole("button", { name: "Floor grid" });
    const reset = screen.getByRole("button", { name: "Reset view" });
    await expect.element(wireframe).toHaveAttribute("aria-pressed", "false");
    await expect.element(grid).toHaveAttribute("aria-pressed", "false");
    await expect.element(reset).toBeVisible();
    expect(screen.getByRole("button", { name: /animation/i }).query()).toBeNull();

    const redirected: Array<{ key: string; shouldRedirect: boolean }> = [];
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      redirected.push({ key: event.key, shouldRedirect: shouldTypeToFocusComposer(event) });
    };
    window.addEventListener("keydown", onCaptureKeyDown, { capture: true });
    try {
      (canvas.element() as HTMLElement).focus();
      await userEvent.keyboard("w");
      await expect.element(wireframe).toHaveAttribute("aria-pressed", "true");
      await userEvent.keyboard("g");
      await expect.element(grid).toHaveAttribute("aria-pressed", "true");
      await userEvent.keyboard("r");
      expect(redirected).toEqual([
        { key: "w", shouldRedirect: false },
        { key: "g", shouldRedirect: false },
        { key: "r", shouldRedirect: false },
      ]);
    } finally {
      window.removeEventListener("keydown", onCaptureKeyDown, { capture: true });
    }
    await userEvent.click(wireframe);
    await expect.element(wireframe).toHaveAttribute("aria-pressed", "false");
  });

  it("defaults animations to paused and supports playback, clip selection, and rest pose", async () => {
    using src = modelObjectUrl(createTestGlb({ animations: ["Orbit", ""] }));
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="animated.glb" />
      </div>,
    );

    const playButton = screen.getByRole("button", { name: "Play animation" });
    await expect.element(playButton).toBeVisible();
    const picker = screen.getByRole("combobox", { name: "Animation" });
    await expect.element(picker).toHaveTextContent("Orbit");

    const canvas = screen.getByLabelText("3D model preview: animated.glb");
    (canvas.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(screen.getByRole("button", { name: "Pause animation" })).toBeVisible();

    await userEvent.click(picker);
    await expect.element(page.getByRole("option", { name: "Animation 2" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Animation 2" }));
    await expect.element(picker).toHaveTextContent("Animation 2");
    await expect.element(screen.getByRole("button", { name: "Pause animation" })).toBeVisible();

    await userEvent.click(picker);
    await userEvent.click(page.getByRole("option", { name: "Rest pose" }));
    await expect.element(picker).toHaveTextContent("Rest pose");
    await expect.element(screen.getByRole("button", { name: "Play animation" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Play animation" }));
    await expect.element(screen.getByRole("button", { name: "Pause animation" })).toBeVisible();
    await expect.element(picker).toHaveTextContent("Orbit");
  });

  it("decodes Draco-compressed geometry with the bundled decoder", async () => {
    using src = modelObjectUrl(createDracoGlb());
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="compressed.glb" />
      </div>,
    );

    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
  });

  it("hides the clip picker for single-clip animated models", async () => {
    using src = modelObjectUrl(createTestGlb({ animations: ["Spin"] }));
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="single-clip.glb" />
      </div>,
    );

    await expect.element(screen.getByRole("button", { name: "Play animation" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Animation" }).query()).toBeNull();
  });

  it("renders a translatable error message for invalid GLB bytes", async () => {
    using src = modelObjectUrl(new Uint8Array([0x00, 0x01, 0x02, 0x03]));
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="broken.glb" />
      </div>,
    );

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("This file is damaged or is not a valid GLB model.");
    expect(screen.getByRole("button", { name: "Try again" }).query()).toBeNull();
  });

  it("prompts before loading an oversized model and loads after Load anyway", async () => {
    using src = modelObjectUrl(createTestGlb());
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="huge.glb" sizeBytes={MODEL_PREVIEW_MAX_BYTES + 1} />
      </div>,
    );

    await expect
      .element(screen.getByRole("alert").getByText("This file is too large to preview."))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Load anyway" }));
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
  });

  it("handles WebGL context loss, delegates retry to onRetry, and restores automatically on recovery", async () => {
    const onRetry = vi.fn();
    using src = modelObjectUrl(createTestGlb());
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="context.glb" onRetry={onRetry} />
      </div>,
    );

    const canvas = screen.getByLabelText("3D model preview: context.glb");
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();

    canvas.element().dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    await expect
      .element(
        screen
          .getByRole("alert")
          .getByText("The 3D graphics context was lost. Try reloading the preview."),
      )
      .toBeVisible();
    const retryButton = screen.getByRole("button", { name: "Try again" });
    await expect.element(retryButton).toBeVisible();
    await userEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledOnce();

    canvas.element().dispatchEvent(new Event("webglcontextrestored"));
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
    expect(screen.getByRole("alert").query()).toBeNull();
  });
});

const TRIANGLE_FBX = asciiFbx();

/** Holds each parse's time limit until the test calls it. */
function holdTimeLimits() {
  const limits: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  return { limits, [Symbol.dispose]: () => timeout.mockRestore() };
}

describe("FBX models", () => {
  it("waits for embedded PNG and TGA textures", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 1;
    // An uncompressed 24-bit image, two pixels wide.
    const tga = [0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 0, 24, 0, 0, 0, 255, 0, 255, 0];
    const source = asciiFbx([
      { fileName: "paint.png", base64: canvas.toDataURL("image/png").split(",")[1]! },
      { fileName: "paint.tga", base64: btoa(String.fromCharCode(...tga)) },
    ]);
    const { scene, missingTextures } = await parseFbxModel(
      new TextEncoder().encode(source).buffer,
      new AbortController().signal,
    );

    const widths: unknown[] = [];
    scene.traverse((node) => {
      if ("material" in node)
        widths.push((node.material as { map?: { image?: { width: number } } }).map?.image?.width);
    });
    expect(widths).toEqual([2, 2]);
    expect(missingTextures).toBe(false);
  });

  it("requests no texture a file names by URL, and says that textures are missing", async () => {
    const texture = `${location.origin}/tracking-pixel.png`;
    const requested: string[] = [];
    const observer = new PerformanceObserver((list) => {
      requested.push(...list.getEntries().map((entry) => entry.name));
    });
    observer.observe({ type: "resource" });
    using src = modelObjectUrl(asciiFbx([{ fileName: texture }]));
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="wood.fbx" />
      </div>,
    );

    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
    await expect.element(screen.getByText(/^Some textures are missing/)).toBeVisible();
    const control = `${location.origin}/control.png`;
    await fetch(control);
    await vi.waitFor(() => expect(requested).toContain(control));
    observer.disconnect();
    expect(requested).not.toContain(texture);
  });

  it("stops a parse that never returns while the page keeps working", async () => {
    using time = holdTimeLimits();
    using terminate = vi.spyOn(Worker.prototype, "terminate");
    using hanging = modelObjectUrl(HANGING_FBX);
    using src = modelObjectUrl(TRIANGLE_FBX);
    const viewers = (loadSecond: boolean) => (
      <div className="flex h-[840px] w-[640px] flex-col">
        <ModelFilePreview src={hanging.url} name="hanging.fbx" />
        {loadSecond ? <ModelFilePreview src={src.url} name="triangle.fbx" /> : null}
      </div>
    );
    await using screen = await render(viewers(false));
    await vi.waitFor(() => expect(time.limits).toHaveLength(1));

    // A file opened later loads, so the page is responsive and the first parse is still running.
    await screen.rerender(viewers(true));
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
    expect(terminate).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert").query()).toBeNull();

    time.limits[0]!.abort();
    await expect
      .element(screen.getByRole("alert").getByText("This FBX file took too long to read."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    expect(terminate).toHaveBeenCalledTimes(2);
  });

  it("stops the parse when the preview closes", async () => {
    using time = holdTimeLimits();
    using terminate = vi.spyOn(Worker.prototype, "terminate");
    using src = modelObjectUrl(HANGING_FBX);
    await using screen = await render(<ModelFilePreview src={src.url} name="hanging.fbx" />);
    await vi.waitFor(() => expect(time.limits).toHaveLength(1));
    expect(terminate).not.toHaveBeenCalled();

    await screen.rerender(null);
    await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce());
  });

  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Unavoidable two full WebGL/PMREM renders in SwiftShader (4-10s each on loaded CI runners).
  it("switches an attached ASCII file between 3D and source", { timeout: 30_000 }, async () => {
    const file = new Blob([TRIANGLE_FBX]);
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <AttachmentFilePreview name="triangle.fbx" mimeType="" sizeBytes={file.size} file={file} />
      </div>,
    );
    const canvas = screen.getByLabelText("3D model preview: triangle.fbx");
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Show source" }));
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "",
      ).toContain("; FBX 7.4.0 project file"),
    );
    expect(canvas.query()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show 3D model" }));
    await expect.element(screen.getByText("1 mesh · 1 triangle")).toBeVisible();
  });

  it("offers no source for an attached binary file", async () => {
    const header = "Kaydara FBX Binary  \0\x1a\0";
    const file = new Blob([header, new Uint32Array([6100, 0]), new Uint8Array(200).fill(0xff)]);
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <AttachmentFilePreview name="old.fbx" mimeType="" sizeBytes={file.size} file={file} />
      </div>,
    );
    await expect
      .element(screen.getByRole("alert").getByText(/^This file uses an old FBX version/))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Show source" }).query()).toBeNull();
  });

  it("renders a skeleton-only animated FBX with bone stats, notice, hidden wireframe, and playback", async () => {
    using src = modelObjectUrl(asciiSkeletonFbx());
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="walk.fbx" />
      </div>,
    );

    const canvas = screen.getByLabelText("3D model preview: walk.fbx");
    await expect.element(canvas).toBeVisible();
    await expect.element(screen.getByText("3 bones")).toBeVisible();
    await expect.element(screen.getByText("Skeleton only · this file has no meshes")).toBeVisible();
    expect(screen.getByText(/0 meshes/).query()).toBeNull();

    expect(screen.getByRole("button", { name: "Wireframe" }).query()).toBeNull();
    await expect.element(canvas).toHaveAttribute("aria-keyshortcuts", "R G Space");

    const grid = screen.getByRole("button", { name: "Floor grid" });
    await expect.element(grid).toHaveAttribute("aria-pressed", "false");

    const playButton = screen.getByRole("button", { name: "Play animation" });
    await expect.element(playButton).toBeVisible();
    await userEvent.click(playButton);
    const pauseButton = screen.getByRole("button", { name: "Pause animation" });
    await expect.element(pauseButton).toBeVisible();
    await userEvent.click(pauseButton);
    await expect.element(screen.getByRole("button", { name: "Play animation" })).toBeVisible();

    const redirected: Array<{ key: string; shouldRedirect: boolean }> = [];
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      redirected.push({ key: event.key, shouldRedirect: shouldTypeToFocusComposer(event) });
    };
    window.addEventListener("keydown", onCaptureKeyDown, { capture: true });
    try {
      (canvas.element() as HTMLElement).focus();
      await userEvent.keyboard("w");
      await userEvent.keyboard("g");
      await expect.element(grid).toHaveAttribute("aria-pressed", "true");
      expect(redirected).toEqual([
        { key: "w", shouldRedirect: true },
        { key: "g", shouldRedirect: false },
      ]);
    } finally {
      window.removeEventListener("keydown", onCaptureKeyDown, { capture: true });
    }
  });
});
