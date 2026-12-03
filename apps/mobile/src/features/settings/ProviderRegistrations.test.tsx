import { type ProviderInstanceMutation, type ServerSettings } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { SettingsTarget } from "./settings-environment-filter";

const { Content, Action, mutate, activity } = vi.hoisted(() => ({
  Content: (props: { children?: ReactNode }) => props.children,
  Action: (props: { title?: string; label?: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label ?? props.title}</button>
  ),
  mutate:
    vi.fn<
      (request: {
        input: { providerInstanceMutation: ProviderInstanceMutation };
      }) => Promise<{ _tag: "Success" }>
    >(),
  activity: vi.fn(),
}));

vi.mock("react-native", () => ({ View: Content }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: Action }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/Button", () => ({ Button: Action }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: Action }));
vi.mock("../../components/ui/NavigationRow", () => ({ NavigationRow: Action }));
vi.mock("../../components/ui/ListRowLayout", () => ({ ListRowLayout: () => null }));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: (props: { value: boolean; onValueChange: (value: boolean) => void }) => (
    <button onClick={() => props.onValueChange(!props.value)}>
      {props.value ? "Disable" : "Enable"}
    </button>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Content }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Content }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: Content }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ className, children }: { className: string; children: ReactNode }) => (
    <span className={className}>{children}</span>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    props.actions.map(({ id, title }) => (
      <button key={id} onClick={() => props.onPressAction({ nativeEvent: { event: id } })}>
        Add {title}
      </button>
    )),
}));
vi.mock("../../components/ui/Dialog", () => ({
  prompt: (props: { initialValue: string; onConfirm: (name: string) => void }) =>
    props.onConfirm(props.initialValue),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    getProviderInstanceActivity: { permissionAtom: () => true },
    updateSettings: { permissionAtom: () => true },
    mutateProviderInstance: mutate,
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === mutate ? mutate : activity),
}));

import { ProviderRegistrations } from "./ProviderRegistrations";

it("registers the first provider and holds deletion when a task starts after opening the confirmation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  let providerInstances: ServerSettings["providerInstances"] = {};
  const draw = () =>
    root.render(
      <ProviderRegistrations
        environment={
          {
            environmentId: "machine",
            serverConfig: { settings: { explicitProviderRegistration: true, providerInstances } },
          } as SettingsTarget
        }
        providers={[]}
        renderAccount={() => null}
      />,
    );
  mutate.mockImplementation(async ({ input: { providerInstanceMutation: mutation } }) => {
    providerInstances =
      mutation.operation === "remove" ? {} : { [mutation.instanceId]: mutation.instance };
    draw();
    return { _tag: "Success" };
  });
  activity
    .mockResolvedValueOnce({ _tag: "Success", value: { hasActiveTasks: false } })
    .mockResolvedValueOnce({ _tag: "Success", value: { hasActiveTasks: true } });
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };

  try {
    act(draw);
    expect(container.textContent).toContain("No providers configured.");
    await click("Add Codex");
    expect(container.textContent).not.toContain("Delete Provider");
    await click("Codex");
    await click("Disable");
    expect(mutate.mock.lastCall?.[0].input.providerInstanceMutation).toMatchObject({
      operation: "upsert",
      requireExisting: true,
    });
    await click("Enable");
    await click("Delete Provider");
    expect(container.textContent).not.toContain("running tasks");
    await click("Delete Provider");
    expect(container.querySelector(".text-danger-foreground")?.textContent).toContain(
      "This provider has running tasks.",
    );
    expect(Object.keys(providerInstances)).toEqual(["codex"]);
    await click("Delete Provider");
    expect(container.textContent).toContain("No providers configured.");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
