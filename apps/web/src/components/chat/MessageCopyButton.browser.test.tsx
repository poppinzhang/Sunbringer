import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { ANCHORED_COPY_TOAST_TIMEOUT_MS } from "../ui/anchoredCopyToast";
import { AnchoredToastProvider } from "../ui/toast";
import { MessageCopyButton } from "./MessageCopyButton";

it("explains a denied clipboard write and lets the same message be copied again", async () => {
  await using screen = await render(
    <AnchoredToastProvider timeout={0}>
      <MessageCopyButton text="A message to copy" />
    </AnchoredToastProvider>,
  );
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new DOMException("Clipboard access denied", "NotAllowedError"))
    .mockResolvedValue(undefined);
  using _fallback = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using _console = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const copy = screen.getByRole("button", { name: "Copy message" });
  await copy.click();

  await expect.element(page.getByText("Failed to copy text to the clipboard.")).toBeVisible();
  await expect.element(copy).toBeEnabled();
  await page.getByRole("button", { name: "Dismiss notification" }).click();

  using _timers = fakeTimers();
  await copy.click();
  const copied = screen.getByRole("button", { name: "Copied", exact: true });
  await expect.element(copied).toHaveFocus();
  expect(copied.element()).toBeDisabled();
  await expect.element(page.getByText("Copied!", { exact: true })).not.toBeInTheDocument();
  expect(write).toHaveBeenLastCalledWith("A message to copy");
  await userEvent.keyboard("{Enter}");
  expect(write).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTime(ANCHORED_COPY_TOAST_TIMEOUT_MS));
  expect(copy.element()).toBeEnabled();
});
