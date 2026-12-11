import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { TailnetStatus as Status } from "../../../modules/sunbringer-tailnet";

const node = vi.hoisted(() => ({
  preferences: { enabled: false, controlURL: "" },
  configure: vi.fn(),
  status: vi.fn(),
  discover: vi.fn(),
  open: vi.fn(),
  appStateListeners: new Set<(state: string) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (_: string, listener: (state: string) => void) => {
      node.appStateListeners.add(listener);
      return { remove: () => node.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock("../../connection/tailnet", () => ({
  getTailnetPreferences: () => node.preferences,
  configureTailnet: node.configure,
  readTailnetStatus: node.status,
  discoverTailnetServices: node.discover,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: node.open }));

import { useTailnetSetup, type TailnetSetup } from "./useTailnetSetup";

const service = { label: "Studio", environmentId: "environment-studio", routeId: "route-studio" };

function setup(preferences = { enabled: false, controlURL: "" }) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.resetAllMocks();
  node.appStateListeners.clear();
  node.preferences = preferences;
  // Like the node, a change is on record once it is asked for.
  node.configure.mockImplementation(async (enabled: boolean, controlURL: string) => {
    node.preferences = { enabled, controlURL };
  });
  node.discover.mockResolvedValue([service]);
  node.open.mockResolvedValue(true);

  let current!: TailnetSetup;
  function Probe() {
    current = useTailnetSetup(true);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  let mounted = true;
  const unmount = () => {
    if (mounted) act(() => root.unmount());
    mounted = false;
  };
  const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return {
    tailnet: () => current,
    render: () => act(() => root.render(<Probe />)),
    settle,
    run: async (action: (tailnet: TailnetSetup) => void) => {
      act(() => action(current));
      await settle();
    },
    foreground: async () => {
      act(() => node.appStateListeners.forEach((listener) => listener("active")));
      await settle();
    },
    unmount,
    [Symbol.dispose]: () => {
      unmount();
      vi.useRealTimers();
    },
  };
}

it("follows a sign-in from turning Tailscale on to the environments it finds", async () => {
  using form = setup();
  const loginUrl = "https://login.tailscale.com/a/1234";
  node.status
    .mockResolvedValueOnce({ state: "starting" } satisfies Status)
    .mockResolvedValueOnce({ state: "needsLogin" } satisfies Status)
    .mockResolvedValue({ state: "needsLogin", loginUrl } satisfies Status);
  form.render();
  expect(form.tailnet().phase).toBe("off");
  expect(node.status).not.toHaveBeenCalled();

  await form.run((tailnet) => tailnet.setEnabled(true));
  expect(node.configure).toHaveBeenCalledExactlyOnceWith(true, "");
  expect(form.tailnet()).toMatchObject({ enabled: true, phase: "starting" });

  // The page to sign in on arrives after the node asks its server for one.
  await form.settle(2_000);
  expect(form.tailnet()).toMatchObject({ phase: "needsLogin", signInReady: false });
  await form.settle(2_000);
  expect(form.tailnet()).toMatchObject({ phase: "needsLogin", signInReady: true });

  await form.run((tailnet) => tailnet.signIn());
  expect(node.open).toHaveBeenCalledExactlyOnceWith(loginUrl);
  expect(form.tailnet().signInOpened).toBe(true);
  expect(node.discover).not.toHaveBeenCalled();

  node.status.mockResolvedValueOnce({ state: "needsApproval" } satisfies Status);
  await form.foreground();
  expect(form.tailnet()).toMatchObject({ phase: "needsApproval", signInReady: false });
  expect(node.discover).not.toHaveBeenCalled();
  node.status.mockResolvedValue({ state: "running" } satisfies Status);
  await form.settle(2_000);
  expect(form.tailnet()).toMatchObject({
    phase: "running",
    signInOpened: false,
    services: [service],
    failure: null,
  });

  // A running node is asked again only on request.
  const reads = node.status.mock.calls.length;
  await form.settle(10_000);
  expect(node.status).toHaveBeenCalledTimes(reads);
});

it("opens only an https sign-in page", async () => {
  using form = setup({ enabled: true, controlURL: "" });
  node.status.mockResolvedValue({
    state: "needsLogin",
    loginUrl: "tel:+15550100",
  } satisfies Status);
  form.render();
  await form.settle();

  await form.run((tailnet) => tailnet.signIn());
  expect(node.open).not.toHaveBeenCalled();
  expect(form.tailnet()).toMatchObject({ failure: "signIn", signInOpened: false });
});

it("waits for a retry after a failed read, and keeps the list when a refresh fails", async () => {
  using form = setup({ enabled: true, controlURL: "" });
  node.status.mockRejectedValueOnce(new Error("node unavailable"));
  form.render();
  await form.settle();
  expect(form.tailnet()).toMatchObject({ phase: "checking", failure: "status" });
  await form.settle(10_000);
  expect(node.status).toHaveBeenCalledTimes(1);

  node.status.mockResolvedValue({ state: "running" } satisfies Status);
  await form.run((tailnet) => tailnet.refresh());
  expect(form.tailnet()).toMatchObject({ phase: "running", services: [service], failure: null });

  node.discover.mockRejectedValueOnce(new Error("no answer"));
  await form.run((tailnet) => tailnet.refresh());
  expect(form.tailnet()).toMatchObject({
    services: [service],
    failure: "discover",
    refreshing: false,
  });
});

it("drops an answer that arrives after the form is gone or Tailscale was turned off", async () => {
  using form = setup({ enabled: true, controlURL: "" });
  const slow = Promise.withResolvers<Status>();
  node.status.mockReturnValueOnce(slow.promise);
  form.render();

  await form.run((tailnet) => tailnet.setEnabled(false));
  expect(node.configure).toHaveBeenCalledExactlyOnceWith(false, "");
  slow.resolve({ state: "running" });
  await form.settle();
  expect(form.tailnet()).toMatchObject({ enabled: false, phase: "off", services: null });
  expect(node.discover).not.toHaveBeenCalled();

  node.status.mockResolvedValue({ state: "starting" } satisfies Status);
  await form.run((tailnet) => tailnet.setEnabled(true));
  const reads = node.status.mock.calls.length;
  form.unmount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(node.status).toHaveBeenCalledTimes(reads);
  expect(node.appStateListeners.size).toBe(0);
});

it("starts on a Headscale server only once its address is an https one", async () => {
  using form = setup();
  node.status.mockResolvedValue({ state: "starting" } satisfies Status);
  form.render();

  await form.run((tailnet) => tailnet.setCustomControl(true));
  await form.run((tailnet) => tailnet.setControlDraft("http://headscale.example.com"));
  await form.run((tailnet) => tailnet.setEnabled(true));
  expect(node.configure).not.toHaveBeenCalled();
  expect(form.tailnet()).toMatchObject({ enabled: false, controlInvalid: true });

  await form.run((tailnet) => tailnet.setControlDraft(" headscale.example.com "));
  expect(form.tailnet().controlInvalid).toBe(false);
  await form.run((tailnet) => tailnet.setEnabled(true));
  expect(node.configure).toHaveBeenCalledExactlyOnceWith(true, "https://headscale.example.com");
  expect(form.tailnet()).toMatchObject({
    enabled: true,
    controlLocked: true,
    controlDraft: "https://headscale.example.com",
  });

  // The server stays chosen while the node is off, until the switch for it is turned off.
  await form.run((tailnet) => tailnet.setEnabled(false));
  expect(node.configure).toHaveBeenLastCalledWith(false, "https://headscale.example.com");
  await form.run((tailnet) => tailnet.setCustomControl(false));
  expect(node.configure).toHaveBeenLastCalledWith(false, "");
});

it("shows what the node kept when a change fails", async () => {
  using form = setup();
  node.configure.mockRejectedValue(new Error("The embedded tailnet module is unavailable."));
  form.render();

  await form.run((tailnet) => tailnet.setEnabled(true));
  expect(form.tailnet()).toMatchObject({ enabled: false, phase: "off", failure: "configure" });
  expect(node.status).not.toHaveBeenCalled();
});
