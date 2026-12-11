import { expect, it, vi } from "vite-plus/test";
import type { TailnetStatus } from "../../modules/sunbringer-tailnet";

async function setup(stored: string | null = null) {
  vi.resetModules();
  const storage = {
    getItem: () => stored,
    setItem: (_: string, value: string) => {
      stored = value;
    },
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  };
  const node = {
    start: vi.fn(async (_: string) => {}),
    stop: vi.fn(async () => {}),
    status: vi.fn(async (): Promise<TailnetStatus> => ({ state: "running" })),
    openRoute: vi.fn(async (_: string) => "http://127.0.0.1:4133"),
    discover: vi.fn(async () => []),
    resume: vi.fn(async (_longBackground: boolean) => {}),
    listenerActive: vi.fn((_origin: string) => true),
  };
  vi.doMock("expo-secure-store", () => storage);
  vi.doMock("../../modules/sunbringer-tailnet", () => ({ tailnet: node }));
  return {
    api: await import("./tailnet"),
    listeners: await import("./tailnet-listeners"),
    node,
    readStored: () => stored,
  };
}

const routeId = "a".repeat(52);

it("retires queued transfers and restores only owned listeners without replacing a pending login", async () => {
  const { api, node, listeners } = await setup();
  await api.configureTailnet(true, "");
  const first = await api.openTailnetRoute(routeId);
  const transfer = listeners.tailnetTransferSignal(first);
  const caller = new AbortController();
  const download = listeners.withTailnetTransfer(
    first,
    caller.signal,
    (signal) => new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve())),
  );
  api.backgroundTailnet();
  await download;
  expect(transfer?.aborted).toBe(true);
  expect(caller.signal.aborted).toBe(false);
  expect(() => listeners.checkTailnetListener(first)).toThrow("Reconnect");
  await api.resumeTailnet(false);
  expect(listeners.checkTailnetListener(first)).toBe(true);
  expect(listeners.tailnetTransferSignal(first)).not.toBe(transfer);
  const login = {
    state: "needsLogin",
    loginUrl: "https://control.example/register/device",
  } as const;
  node.status.mockResolvedValue(login);
  expect(await api.readTailnetStatus()).toEqual(login);
  api.backgroundTailnet();
  node.listenerActive.mockReturnValue(false);
  await api.resumeTailnet(true);
  expect(() => listeners.checkTailnetListener(first)).toThrow("Reconnect");
  expect(await api.readTailnetStatus()).toEqual(login);
  expect(node.resume.mock.calls).toEqual([[false], [true]]);
  expect(node.start).toHaveBeenCalledOnce();
  expect(node.stop).not.toHaveBeenCalled();
});

it("starts a saved node once across launch and route preparation", async () => {
  const prefs = { enabled: true, controlURL: "https://control.example.test" };
  const { api, node, readStored } = await setup(JSON.stringify(prefs));
  const [, origin] = await Promise.all([api.startSavedTailnet(), api.openTailnetRoute(routeId)]);
  expect(origin).toBe("http://127.0.0.1:4133/");
  expect(node.start.mock.calls).toEqual([[prefs.controlURL]]);
  expect(JSON.parse(readStored()!)).toEqual(prefs);
  node.openRoute.mockResolvedValueOnce("http://192.168.2.1:4133");
  await expect(api.openTailnetRoute(routeId)).rejects.toThrow("invalid listener");
});

it("rejects old listeners and in-flight route opens when the control server changes", async () => {
  const { api, node, listeners } = await setup();
  await api.configureTailnet(true, "");
  const first = await api.openTailnetRoute(routeId);
  expect(listeners.checkTailnetListener(first)).toBe(true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  node.openRoute.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  const pending = api.openTailnetRoute(routeId);
  await entered.promise;
  const switching = api.configureTailnet(true, "https://headscale.test/");
  expect(() => listeners.checkTailnetListener(first)).toThrow("Reconnect");
  await switching;
  release.resolve("http://127.0.0.1:4144");
  await expect(pending).rejects.toThrow("changed");
  expect(node.stop).toHaveBeenCalledOnce();
  expect(node.start.mock.calls).toEqual([[""], ["https://headscale.test"]]);
  await api.configureTailnet(false, "https://headscale.test");
  await expect(api.openTailnetRoute(routeId)).rejects.toMatchObject({
    _tag: "ConnectionBlockedError",
    reason: "configuration",
  });
  await expect(api.readTailnetStatus()).resolves.toEqual({ state: "stopped" });
});

it("restarts a stopped backend on the same control server before opening its route again", async () => {
  const { api, node, listeners } = await setup();
  await api.configureTailnet(true, "");
  const origin = await api.openTailnetRoute(routeId);
  node.status.mockResolvedValueOnce({ state: "stopped" });
  expect(await api.readTailnetStatus()).toMatchObject({ state: "stopped" });
  expect(() => listeners.checkTailnetListener(origin)).toThrow("Reconnect");
  expect(await api.openTailnetRoute(routeId)).toBe(origin);
  expect(listeners.checkTailnetListener(origin)).toBe(true);
  expect(node.stop).toHaveBeenCalledOnce();
  expect(node.start.mock.calls).toEqual([[""], [""]]);
});

it.each(["needsLogin", "needsApproval"] as const)(
  "waits for authentication when the node reports %s",
  async (state) => {
    const { api, node } = await setup();
    await api.configureTailnet(true, "");
    const wake = vi.fn();
    api.subscribeTailnetChanges(wake);
    node.openRoute.mockRejectedValueOnce(new Error("tailnet node is not running"));
    node.status.mockResolvedValueOnce({ state });
    await expect(api.openTailnetRoute(routeId)).rejects.toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "configuration",
      hop: "device",
    });
    await api.readTailnetStatus();
    await api.readTailnetStatus();
    expect(wake).toHaveBeenCalledOnce();
  },
);

it("rejects invalid control origins before replacing the saved configuration", async () => {
  const { api, node, readStored } = await setup();
  for (const address of [
    "http://host.test",
    "https://user@host.test",
    "https://host.test/path",
    "https://host.test/?code=1",
    "https://host.test:0",
    "https://host.test/#secret",
  ]) {
    await expect(api.configureTailnet(true, address)).rejects.toThrow("HTTPS");
  }
  expect(node.start).not.toHaveBeenCalled();
  expect(readStored()).toBeNull();
});
