import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { confirmMock, settingsMock, hydrateMock } = vi.hoisted(() => {
  const confirmMock = vi.fn<(message: string, options?: unknown) => Promise<boolean>>();
  return {
    confirmMock,
    settingsMock: { confirmTerminalClose: true },
    hydrateMock: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("~/hooks/useSettings", () => ({
  getClientSettings: () => settingsMock,
  ensureClientSettingsHydrated: () => hydrateMock(),
}));

vi.mock("~/confirmDialog", () => ({
  requestConfirmDialog: confirmMock,
}));

import { confirmTerminalClose, isTerminalCloseConfirmPending } from "./terminalCloseConfirm";

describe("terminal close confirmation", () => {
  const view = {} as Window;
  beforeEach(() => {
    settingsMock.confirmTerminalClose = true;
    hydrateMock.mockReset();
    hydrateMock.mockResolvedValue(undefined);
    confirmMock.mockReset();
  });

  it("closes single and multiple terminals immediately when confirmation is disabled", async () => {
    settingsMock.confirmTerminalClose = false;

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(true);
    await expect(confirmTerminalClose(["Terminal 1", "Terminal 2"], view)).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);

    settingsMock.confirmTerminalClose = true;
    confirmMock.mockResolvedValue(false);
    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
  });

  it("waits for the saved opt-out before closing immediately after reload", async () => {
    let finishHydration: () => void = () => undefined;
    hydrateMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishHydration = () => {
            settingsMock.confirmTerminalClose = false;
            resolve();
          };
        }),
    );

    const close = confirmTerminalClose(["Terminal 1"], view);
    expect(isTerminalCloseConfirmPending(view)).toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();

    finishHydration();
    await expect(close).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });

  it("asks for confirmation when saved settings cannot be loaded", async () => {
    settingsMock.confirmTerminalClose = false;
    hydrateMock.mockRejectedValue(new Error("storage unavailable"));
    confirmMock.mockResolvedValue(false);

    await expect(confirmTerminalClose(["Terminal 1"], view)).resolves.toBe(false);
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });

  it("clears pending state and resolves false when the dialog rejects", async () => {
    const dialog = Promise.withResolvers<boolean>();
    const shown = Promise.withResolvers<void>();
    confirmMock.mockImplementation(() => {
      shown.resolve();
      return dialog.promise;
    });

    const confirmation = confirmTerminalClose(["Terminal 1"], view);
    expect(isTerminalCloseConfirmPending(view)).toBe(true);

    await shown.promise;
    dialog.reject(new Error("dialog failed"));
    await expect(confirmation).resolves.toBe(false);
    expect(isTerminalCloseConfirmPending(view)).toBe(false);
  });
});
