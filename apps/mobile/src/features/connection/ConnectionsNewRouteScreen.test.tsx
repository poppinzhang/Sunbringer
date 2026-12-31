import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
    // What the app's own Tailscale node offers; null until it has looked.
    offerTailnetServices: (_: ReadonlyArray<TailnetService> | null) => {},
    cameraGranted: false,
    scan: (_: { readonly data: string }) => {},
  },
}));

type TailnetService = {
  readonly label: string;
  readonly environmentId: string;
  readonly routeId: string;
};

vi.mock("react-native", () => ({
  View: Children,
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <div role="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </div>
  ),
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("expo-camera", () => ({
  CameraView: (props: { onBarcodeScanned: (result: { readonly data: string }) => void }) => {
    harness.scan = props.onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [harness.cameraGranted ? { granted: true } : null, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../../connection/tailnet", () => ({
  tailnetRouteOrigin: (routeId: string) => `https://${routeId}.sunbringer-tailnet.invalid`,
}));
vi.mock("./useTailnetSetup", async () => {
  const { useState } = await import("react");
  return {
    useTailnetSetup: () => {
      const [services, setServices] = useState<ReadonlyArray<TailnetService> | null>(null);
      harness.offerTailnetServices = setServices;
      return { services };
    },
  };
});
vi.mock("./TailnetSection", () => ({
  TailnetSection: (props: {
    services: ReadonlyArray<TailnetService>;
    selectedRouteId: string | null;
    onSelectService: (service: TailnetService) => void;
  }) => (
    <>
      {props.services.map((service) => (
        <button
          key={service.routeId}
          aria-label={`tailnet ${service.label}`}
          aria-pressed={service.routeId === props.selectedRouteId}
          onClick={() => props.onSelectService(service)}
        />
      ))}
    </>
  ),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("does not show another feature's error as a pairing failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain("For machines on your local network or tailnet.");

  act(() => root.unmount());
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "https://host.example.ts.net:8443/pair#token=other-pairing-code");
    expect(address.value).toBe("https://host.example.ts.net:8443");
    expect(code.value).toBe("other-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

function mountForm(params?: { readonly routeFor: EnvironmentId }) {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params }} />));
  const address = () => el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const enter = (input: HTMLInputElement, v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const code = () => el.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
  return {
    el,
    address,
    code,
    submit,
    setAddress: (v: string) => enter(address(), v),
    setCode: (v: string) => enter(code(), v),
    enterAddressInstead: () =>
      el.querySelector<HTMLElement>('[aria-label="Enter an address instead"]')!,
    tailnetService: (label: string) =>
      el.querySelector<HTMLButtonElement>(`button[aria-label="tailnet ${label}"]`),
    unmount: () => act(() => root.unmount()),
  };
}

it("keeps a reopened or unfocused form open when an earlier pairing succeeds", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;

  type Outcome = { ok: boolean; error: string | null };
  const firstPairing = Promise.withResolvers<Outcome>();
  const blurredPairing = Promise.withResolvers<Outcome>();
  const finish = (d: PromiseWithResolvers<Outcome>) =>
    act(async () => {
      d.resolve({ ok: true, error: null });
      await d.promise;
    });
  harness.connectPress
    .mockReturnValueOnce(firstPairing.promise)
    .mockReturnValueOnce(blurredPairing.promise)
    .mockResolvedValueOnce({ ok: true, error: null });

  const first = mountForm();
  let second: ReturnType<typeof mountForm> | undefined;
  try {
    first.setAddress("http://100.82.53.91:3773");
    act(() => first.submit().click());
    first.unmount();

    second = mountForm();
    second.setAddress("http://100.82.53.92:3773");
    await finish(firstPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.navigation.dispatch).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.address().value).toBe("http://100.82.53.92:3773");

    act(() => second!.submit().click());
    harness.isFocused = false;
    await finish(blurredPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.submit().disabled).toBe(false);

    harness.isFocused = true;
    await act(async () => second!.submit().click());
    expect(harness.haptics).toHaveBeenCalledWith("success");
    expect(harness.leaveSettingsPage).toHaveBeenCalledWith(
      harness.navigation,
      false,
      "SettingsEnvironments",
    );
  } finally {
    first.unmount();
    second?.unmount();
  }
});

it("sends a tailnet service only the code entered for it, and only when the user connects", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;
  harness.cameraGranted = true;
  harness.connectPress.mockResolvedValue({
    ok: false,
    error: "That pairing code was not accepted.",
  });
  const studio = { label: "Studio", environmentId: "environment-studio", routeId: "route-studio" };
  const cabin = { label: "Cabin", environmentId: "environment-cabin", routeId: "route-cabin" };

  const form = mountForm();
  try {
    act(() => harness.offerTailnetServices([studio, cabin]));

    // A code typed for an address is not the service's to redeem.
    form.setAddress("192.168.1.20:3773");
    form.setCode("code-for-the-address");
    act(() => form.tailnetService("Studio")!.click());
    expect(form.code().value).toBe("");
    // The service's name stands where the typed address was.
    expect(form.address()).toBeNull();
    expect(form.el.textContent).toContain("Studio");

    // Choosing the same service again keeps what was entered for it; another service does not.
    form.setCode("code-for-studio");
    act(() => form.tailnetService("Studio")!.click());
    expect(form.code().value).toBe("code-for-studio");
    act(() => form.tailnetService("Cabin")!.click());
    expect(form.tailnetService("Cabin")!.getAttribute("aria-pressed")).toBe("true");
    expect(form.code().value).toBe("");

    // Nor does a scan's code follow the user to a service.
    act(() => harness.scan({ data: "http://100.82.53.91:3773/pair#token=scanned-code" }));
    expect(form.address().value).toBe("http://100.82.53.91:3773");
    expect(form.code().value).toBe("scanned-code");
    act(() => form.tailnetService("Cabin")!.click());
    expect(form.code().value).toBe("");

    // Going back to a typed address leaves the service's code behind.
    form.setCode("code-for-cabin");
    act(() => form.enterAddressInstead().click());
    expect(form.address().value).toBe("");
    expect(form.code().value).toBe("");
    expect(harness.connectPress).not.toHaveBeenCalled();

    act(() => form.tailnetService("Cabin")!.click());
    form.setCode("code-for-cabin");
    await act(async () => form.submit().click());
    expect(harness.connectPress).toHaveBeenCalledExactlyOnceWith(
      "https://route-cabin.sunbringer-tailnet.invalid/#token=code-for-cabin",
      "environment-cabin",
    );

    // A service the node stops offering takes its code with it, also once it is offered again.
    act(() => harness.offerTailnetServices([studio]));
    expect(form.address().value).toBe("");
    expect(form.code().value).toBe("");
    expect(form.submit().disabled).toBe(true);
    act(() => harness.offerTailnetServices([studio, cabin]));
    expect(form.tailnetService("Cabin")!.getAttribute("aria-pressed")).toBe("false");
    expect(form.submit().disabled).toBe(true);
    expect(harness.connectPress).toHaveBeenCalledTimes(1);
  } finally {
    form.unmount();
    harness.cameraGranted = false;
  }

  // Adding a route to one environment offers that environment only.
  const routeForm = mountForm({ routeFor: EnvironmentId.make(studio.environmentId) });
  try {
    act(() => harness.offerTailnetServices([studio, cabin]));
    expect(routeForm.tailnetService("Studio")).not.toBeNull();
    expect(routeForm.tailnetService("Cabin")).toBeNull();
  } finally {
    routeForm.unmount();
  }
});
