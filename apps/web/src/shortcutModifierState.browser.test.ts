import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { shortcutModifierStore } from "./shortcutModifierState";

const subscribe = () => ({ [Symbol.dispose]: shortcutModifierStore.subscribe(() => {}) });
const send = (type: "keydown" | "keyup", init: KeyboardEventInit) => {
  window.dispatchEvent(new KeyboardEvent(type, init));
  return shortcutModifierStore.getSnapshot();
};

it("tracks physical modifiers and clears a missed release on the next shortcut", () => {
  using _subscription = subscribe();
  const leftShift = { key: "Shift", code: "ShiftLeft" };
  const rightShift = { key: "Shift", code: "ShiftRight" };
  const meta = { key: "Meta", code: "MetaLeft" };

  send("keydown", leftShift);
  send("keydown", rightShift);
  expect(send("keyup", rightShift).shiftKey).toBe(true);

  // The window missed the left Shift release before Command was pressed.
  expect(send("keydown", meta)).toMatchObject({ metaKey: true, shiftKey: false });
  expect(send("keydown", { ...rightShift, metaKey: true })).toMatchObject({
    metaKey: true,
    shiftKey: true,
  });
  expect(send("keyup", { ...meta, metaKey: true, shiftKey: true })).toMatchObject({
    metaKey: false,
    shiftKey: true,
  });
  expect(send("keyup", { ...rightShift, shiftKey: true }).shiftKey).toBe(false);
});

it("ignores poisoned modifier flags on non-modifier keys", () => {
  // Synthetic dictation paste can poison later real key events with metaKey=true.
  using _subscription = subscribe();
  expect(send("keydown", { key: "Enter", code: "Enter", metaKey: true }).metaKey).toBe(false);
});

it("clears a held modifier when a non-modifier key reports it released", () => {
  using _subscription = subscribe();
  expect(send("keydown", { key: "Meta", code: "MetaLeft", metaKey: true }).metaKey).toBe(true);
  expect(send("keydown", { key: "a", code: "KeyA", metaKey: false }).metaKey).toBe(false);
});

it("keeps Shift held until both physical Shift keys are released", async () => {
  using _subscription = subscribe();
  const shiftKeyStates: boolean[] = [];
  for (const step of ["{ShiftLeft>}", "{ShiftRight>}", "{/ShiftLeft}", "{/ShiftRight}"]) {
    await userEvent.keyboard(step);
    shiftKeyStates.push(shortcutModifierStore.getSnapshot().shiftKey);
  }
  expect(shiftKeyStates).toEqual([true, true, true, false]);
});
