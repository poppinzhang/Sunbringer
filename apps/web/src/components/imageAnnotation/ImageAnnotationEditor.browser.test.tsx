import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import ImageAnnotationEditor from "./ImageAnnotationEditor";

it("exports the visible marks at original resolution after undo and redo", async () => {
  await page.viewport(1080, 720);
  const source = document.createElement("canvas");
  source.width = 800;
  source.height = 450;
  const context = source.getContext("2d")!;
  context.fillStyle = "#f6f7fa";
  context.fillRect(0, 0, 800, 450);
  context.fillStyle = "#202632";
  context.font = "bold 32px system-ui";
  context.fillText("Appearance", 52, 78);
  context.font = "18px system-ui";
  context.fillText("Use system theme", 52, 144);
  const onClose = vi.fn();
  await using _screen = await render(
    <ImageAnnotationEditor src={source.toDataURL()} name="settings.png" onClose={onClose} />,
  );
  const canvas = page.getByRole("img", { name: "Image annotation canvas" });
  await expect.element(canvas).toBeVisible();
  const undo = page.getByRole("button", { name: "Undo" });
  await userEvent.click(page.getByRole("button", { name: "Freehand" }));
  await userEvent.click(canvas);
  await userEvent.click(undo);
  await expect.element(undo).toBeDisabled();
  await userEvent.click(page.getByRole("button", { name: "Redo" }));
  await userEvent.click(page.getByRole("button", { name: "Close annotation editor" }));
  await userEvent.click(page.getByRole("button", { name: "Keep editing" }));
  await userEvent.click(page.getByRole("button", { name: "Text annotation" }));
  const bounds = canvas.element().getBoundingClientRect();
  await userEvent.click(canvas, { position: { x: bounds.width * 0.1, y: bounds.height * 0.6 } });
  await userEvent.fill(page.getByRole("textbox", { name: "Annotation text" }), "Align the heading");
  await userEvent.click(page.getByRole("button", { name: "Add text" }));
  const download = Promise.withResolvers<{ name: string; blob: Blob }>();
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    void fetch(this.href).then(async (response) => {
      download.resolve({ name: this.download, blob: await response.blob() });
    });
  });
  await userEvent.click(page.getByRole("button", { name: "Export PNG" }));
  const { name, blob } = await download.promise;
  expect(name).toBe("settings-annotated.png");
  expect(blob.type).toBe("image/png");
  const result = await createImageBitmap(blob);
  expect([result.width, result.height]).toEqual([800, 450]);
  context.drawImage(result, 0, 0);
  result.close();
  // The centered dot can straddle pixels when the fitted surface has fractional dimensions.
  const [red, green, blue] = context.getImageData(400, 225, 1, 1).data;
  expect(red!).toBeGreaterThan(2 * Math.max(green!, blue!));
  expect(Array.from(context.getImageData(82, 272, 1, 1).data)).not.toEqual([246, 247, 250, 255]);
  expect(Array.from(context.getImageData(0, 0, 1, 1).data)).toEqual([246, 247, 250, 255]);
  await userEvent.click(page.getByRole("button", { name: "Close annotation editor" }));
  expect(onClose).toHaveBeenCalledOnce();
});
