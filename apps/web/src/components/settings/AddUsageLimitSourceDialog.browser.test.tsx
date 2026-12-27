import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const updateSettings = vi.hoisted(() => vi.fn());

vi.mock(import("./SettingsItemRow"), async (original) => ({
  ...(await original()),
  useSaveEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { UsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("UsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    updateSettings.mockReset().mockResolvedValue(true);
    const onClose = vi.fn();
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: "cliproxy", saved: null }}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
        onClose={onClose}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "cliproxy-hub.example.ts.net-8318": expect.objectContaining({
          url: "https://hub.example.ts.net:8318",
          managementKey: "secret-key",
        }),
      },
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});
