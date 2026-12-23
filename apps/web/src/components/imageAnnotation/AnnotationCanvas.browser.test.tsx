import { expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";
import { AnnotationCanvas } from "./AnnotationCanvas";

function touch(canvas: Element, type: string, pointerId: number, x: number, y: number) {
  const rect = canvas.getBoundingClientRect();
  canvas.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerType: "touch",
      pointerId,
      clientX: rect.left + x,
      clientY: rect.top + y,
    }),
  );
}

it("maps the fitted image to original pixels and drops a cancelled touch", async () => {
  const image = new Image();
  image.src =
    'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"/>';
  await image.decode();
  const onAddMark = vi.fn();
  await using screen = await render(
    <div style={{ width: 240, height: 240 }}>
      <AnnotationCanvas
        image={image}
        marks={[]}
        tool="rectangle"
        color="#ff0000"
        label="Canvas"
        onAddMark={onAddMark}
        onPlaceText={() => {}}
      />
    </div>,
  );
  const canvas = screen.getByRole("img", { name: "Canvas" }).element();
  const host = screen.container.firstElementChild!.getBoundingClientRect();
  const rect = canvas.getBoundingClientRect();
  expect(rect.width).toBe(240);
  expect(rect.height).toBe(120);
  expect(rect.top - host.top).toBe(60);
  // Synthetic touch IDs have no native capture slot.
  using _capture = vi.spyOn(canvas, "setPointerCapture").mockImplementation(() => {});
  const send = (type: string, id: number, x: number, y: number) => touch(canvas, type, id, x, y);
  send("pointerdown", 1, 60, 30);
  send("pointermove", 1, 180, 90);
  send("pointercancel", 1, 180, 90);
  send("pointerup", 1, 180, 90);
  send("pointerdown", 2, 180, 90);
  send("pointerdown", 3, 10, 10);
  send("pointerup", 3, 90, 90);
  send("pointerup", 2, 30, -10);
  expect(onAddMark.mock.calls).toEqual([
    [{ kind: "rectangle", color: "#ff0000", start: { x: 900, y: 450 }, end: { x: 150, y: 0 } }],
  ]);
});

it("pans across full-size pixels and annotates the visible part of a long image", async () => {
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="6000"><rect width="1200" height="6000" fill="red"/><rect y="5500" width="1200" height="500" fill="blue"/></svg>',
  )}`;
  await image.decode();
  const onAddMark = vi.fn();
  const editor = (panning: boolean) => (
    <div style={{ width: 240, height: 200 }}>
      <AnnotationCanvas
        image={image}
        marks={[]}
        actualSize
        panning={panning}
        tool="rectangle"
        color="#ff0000"
        label="Canvas"
        onAddMark={onAddMark}
        onPlaceText={() => {}}
      />
    </div>
  );
  await using screen = await render(editor(true));
  const canvas = screen.getByRole("img", { name: "Canvas" }).element();
  const viewport = screen.container.firstElementChild!.firstElementChild!;
  const backdrop = screen.container.querySelector<HTMLCanvasElement>('canvas[aria-hidden="true"]')!;
  expect(viewport.scrollHeight).toBe(6000);
  expect(backdrop.height).toBeLessThanOrEqual(400);
  using _capture = vi.spyOn(canvas, "setPointerCapture").mockImplementation(() => {});
  touch(canvas, "pointerdown", 1, 120, 150);
  touch(canvas, "pointermove", 1, 20, 30);
  touch(canvas, "pointerup", 1, 20, 30);
  expect(viewport.scrollLeft).toBe(100);
  expect(viewport.scrollTop).toBe(120);
  expect(onAddMark).not.toHaveBeenCalled();

  viewport.scrollTo(100, 5600);
  const context = backdrop.getContext("2d")!;
  await vi.waitFor(() =>
    expect([...context.getImageData(10, 10, 1, 1).data]).toEqual([0, 0, 255, 255]),
  );
  await screen.rerender(editor(false));
  touch(canvas, "pointerdown", 2, 20, 30);
  touch(canvas, "pointerup", 2, 60, 80);
  expect(onAddMark.mock.calls).toEqual([
    [{ kind: "rectangle", color: "#ff0000", start: { x: 120, y: 5630 }, end: { x: 160, y: 5680 } }],
  ]);
});

it("draws a stroke through the pen moves WSLg reports during a mouse press", async () => {
  const image = new Image();
  image.src =
    'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"/>';
  await image.decode();
  const onAddMark = vi.fn();
  await using screen = await render(
    <div style={{ width: 240, height: 120 }}>
      <AnnotationCanvas
        image={image}
        marks={[]}
        tool="stroke"
        color="#ff0000"
        label="Canvas"
        onAddMark={onAddMark}
        onPlaceText={() => {}}
      />
    </div>,
  );
  const canvas = screen.getByRole("img", { name: "Canvas" }).element();
  using _capture = vi.spyOn(canvas, "setPointerCapture").mockImplementation(() => {});
  const { left, top } = canvas.getBoundingClientRect();
  const send = (type: string, pointer: PointerEventInit, x: number, y: number) =>
    canvas.dispatchEvent(
      new PointerEvent(type, { bubbles: true, ...pointer, clientX: left + x, clientY: top + y }),
    );
  const mouse = { pointerId: 1, pointerType: "mouse" };
  const pen = { pointerId: 2, pointerType: "pen" };

  send("pointerdown", { ...mouse, buttons: 1 }, 20, 20);
  send("pointermove", { ...pen, buttons: 1 }, 60, 40);
  send("pointermove", pen, 200, 100);
  send("pointerup", mouse, 80, 60);

  expect(onAddMark.mock.calls).toEqual([
    [
      {
        kind: "stroke",
        color: "#ff0000",
        points: [
          { x: 20, y: 20 },
          { x: 60, y: 40 },
          { x: 80, y: 60 },
        ],
      },
    ],
  ]);
});
