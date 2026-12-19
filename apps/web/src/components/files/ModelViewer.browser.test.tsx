import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import "~/index.css";

import { render } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { ModelFilePreview } from "./ModelFilePreview";
import { MODEL_PREVIEW_MAX_BYTES } from "./ModelViewer";

function createTestGlb(options: { readonly animations?: readonly string[] } = {}): ArrayBuffer {
  const values = new Float32Array([0, 0, 0, 2, 0, 0, 0, 4, 6, 0, 1, 1, 2, 3, 2, 2, 3]);
  const animations = (options.animations ?? []).map((name) => ({
    name,
    channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
    samplers: [{ input: 1, output: 2 }],
  }));
  const json = new TextEncoder().encode(
    JSON.stringify({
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

function glbObjectUrl(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) {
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
    using src = glbObjectUrl(createTestGlb({ animations: ["Orbit", ""] }));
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

  it("hides the clip picker for single-clip animated models", async () => {
    using src = glbObjectUrl(createTestGlb({ animations: ["Spin"] }));
    await using screen = await render(
      <div className="flex h-[420px] w-[640px] flex-col">
        <ModelFilePreview src={src.url} name="single-clip.glb" />
      </div>,
    );

    await expect.element(screen.getByRole("button", { name: "Play animation" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Animation" }).query()).toBeNull();
  });

  it("renders a translatable error message for invalid GLB bytes", async () => {
    using src = glbObjectUrl(new Uint8Array([0x00, 0x01, 0x02, 0x03]));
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
    using src = glbObjectUrl(createTestGlb());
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
    using src = glbObjectUrl(createTestGlb());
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
