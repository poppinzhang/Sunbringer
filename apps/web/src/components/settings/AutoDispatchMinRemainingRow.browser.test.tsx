import { act, render } from "../../../test/render";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

const state = vi.hoisted(() => ({
  mixed: false,
  updateSettings:
    vi.fn<(patch: ScopedSettingsPatch, options?: { readonly onFailed?: () => void }) => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  useScopedSettingsMixed: () => state.mixed,
  useUpdateScopedSettings: () => state.updateSettings,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control }) => <div>{control}</div>,
}));

import { AutoDispatchMinRemainingRow } from "./AutoDispatchMinRemainingRow";

const setup = (mixed: boolean) => {
  state.mixed = mixed;
  state.updateSettings.mockReset();
};
const field = () => page.getByRole("textbox", { name: "Minimum usage left in percent" });
const stepper = (direction: "Decrease" | "Increase") =>
  page.getByRole("button", { name: `${direction} Minimum usage left` });
const saves = () =>
  state.updateSettings.mock.calls.map(([patch]) => patch.autoDispatchMinRemainingPercent);

it("saves a typed 0, stops the stepper there, and shows the saved value after a failed save", async () => {
  setup(false);
  await using _screen = await render(<AutoDispatchMinRemainingRow />);

  await expect.element(field()).toHaveValue("5");
  await userEvent.fill(field(), "0");
  await userEvent.keyboard("{Enter}");
  expect(saves()).toEqual([0]);
  await expect.element(field()).toHaveValue("0");
  await expect.element(stepper("Decrease")).toBeDisabled();

  await userEvent.click(stepper("Increase"));
  expect(saves()).toEqual([0, 1]);

  await act(() => state.updateSettings.mock.calls.at(-1)?.[1]?.onFailed?.());
  await expect.element(field()).toHaveValue("5");
});

it("saves to every target while they differ, even the value the first one holds", async () => {
  setup(true);
  await using _screen = await render(<AutoDispatchMinRemainingRow />);

  await expect.element(field()).toHaveValue("");
  await expect.element(field()).toHaveAttribute("placeholder", "Mixed");
  await userEvent.fill(field(), "5");
  await userEvent.tab();
  expect(saves()).toEqual([5]);
});
