import { RegistryContext } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthPairingCredentialResult,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EMBEDDED_TAILNET_SERVICE_PORT,
  type EmbeddedTailnetStatus,
} from "@t3tools/contracts/tailnet";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { authEnvironment } from "../../state/auth";
import { serverEnvironment } from "../../state/server";
import { render } from "../../../test/render";
import { EmbeddedTailnetSettings } from "./EmbeddedTailnetSettings";

const environmentId = EnvironmentId.make("local");

const runningStatus: EmbeddedTailnetStatus = {
  enabled: true,
  phase: "running",
  controlUrl: "",
  hostname: "studio",
  magicDnsName: "studio.tail.ts.net",
  tailscaleIps: ["100.64.0.12"],
  tags: [],
  tagged: false,
  port: EMBEDDED_TAILNET_SERVICE_PORT,
  binaryAvailable: true,
};

const createdCode: AuthPairingCredentialResult = {
  id: "link-1",
  credential: "Q8RZ3NWD5KTC",
  // Far enough out that the inline code never expires mid-test.
  expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
};

const rotatedCode: AuthPairingCredentialResult = {
  id: "link-2",
  credential: "H7KM9PXB4V2N",
  expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
};

function stubTailnetRuntime(status: EmbeddedTailnetStatus = runningStatus) {
  const stack = new DisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());

  const statusAtom = Atom.make(AsyncResult.success<EmbeddedTailnetStatus, never>(status));
  const allowedAtom = Atom.make(true);

  stack.use(
    vi.spyOn(serverEnvironment, "embeddedTailnetStatus").mockReturnValue(statusAtom as never),
  );
  stack.use(
    vi
      .spyOn(serverEnvironment.configureEmbeddedTailnet, "permissionAtom")
      .mockReturnValue(allowedAtom),
  );
  stack.use(
    vi.spyOn(serverEnvironment.resetEmbeddedTailnet, "permissionAtom").mockReturnValue(allowedAtom),
  );
  const createPairingCredential = stack.use(
    vi
      .spyOn(authEnvironment.createPairingCredential, "run")
      .mockImplementation(() => Effect.succeed(createdCode)),
  );
  const revokePairingLink = stack.use(
    vi
      .spyOn(authEnvironment.revokePairingLink, "run")
      .mockImplementation(() => Effect.succeed({ revoked: true })),
  );

  return {
    registry,
    statusAtom,
    createPairingCredential,
    revokePairingLink,
    [Symbol.dispose]: () => stack.dispose(),
  };
}

function makeElement(
  registry: AtomRegistry.AtomRegistry,
  overrides: {
    readonly canWriteAccess?: boolean;
    readonly delegatableScopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly activePairingLinkIds?: ReadonlySet<string> | null;
    readonly remoteClientsDenial?: string | undefined;
    readonly onPairingLinkCreated?: (created: AuthPairingCredentialResult) => void;
  } = {},
) {
  return (
    <RegistryContext.Provider value={registry}>
      <EmbeddedTailnetSettings
        environmentId={environmentId}
        savedSettings={{ enabled: true, controlUrl: "", hostname: "" }}
        managedPolicy={undefined}
        remoteClientsDenial={overrides.remoteClientsDenial}
        canWriteAccess={overrides.canWriteAccess ?? true}
        delegatableScopes={overrides.delegatableScopes ?? [...AuthStandardClientScopes]}
        activePairingLinkIds={overrides.activePairingLinkIds ?? null}
        onPairingLinkCreated={overrides.onPairingLinkCreated ?? (() => {})}
      />
    </RegistryContext.Provider>
  );
}

describe("EmbeddedTailnetSettings pairing code", () => {
  it("creates a pairing code with filtered standard scopes, displays it formatted, and copies the raw credential", async () => {
    using runtime = stubTailnetRuntime();
    const onPairingLinkCreated = vi.fn();
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    await using screen = await render(
      makeElement(runtime.registry, {
        delegatableScopes: [AuthOrchestrationReadScope, AuthAccessWriteScope, "relay:read"],
        onPairingLinkCreated,
      }),
    );

    await screen.getByRole("button", { name: "Create pairing code" }).click();

    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy" })).toHaveFocus();
    expect(runtime.createPairingCredential).toHaveBeenCalledWith(runtime.registry, {
      environmentId,
      input: { scopes: [AuthOrchestrationReadScope, AuthAccessWriteScope] },
    });
    expect(onPairingLinkCreated).toHaveBeenCalledWith(createdCode);

    await screen.getByRole("button", { name: "Copy" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(write).toHaveBeenCalledWith("Q8RZ3NWD5KTC");
  });

  it("rotates the pairing code on New code (revoking the prior link) and revokes on Revoke", async () => {
    using runtime = stubTailnetRuntime();
    runtime.createPairingCredential
      .mockImplementationOnce(() => Effect.succeed(createdCode))
      .mockImplementationOnce(() => Effect.succeed(rotatedCode));

    await using screen = await render(makeElement(runtime.registry));

    await screen.getByRole("button", { name: "Create pairing code" }).click();
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();

    await screen.getByRole("button", { name: "New code" }).click();
    await expect.element(screen.getByText("H7KM-9PXB-4V2N")).toBeVisible();
    expect(runtime.revokePairingLink).toHaveBeenCalledWith(runtime.registry, {
      environmentId,
      input: { id: "link-1" },
    });

    await screen.getByRole("button", { name: "Revoke" }).click();

    const createButton = screen.getByRole("button", { name: "Create pairing code" });
    await expect.element(createButton).toBeVisible();
    await expect.element(createButton).toHaveFocus();
    expect(screen.getByText("H7KM-9PXB-4V2N").query()).toBeNull();
    expect(runtime.revokePairingLink).toHaveBeenLastCalledWith(runtime.registry, {
      environmentId,
      input: { id: "link-2" },
    });
  });

  it("keeps the active pairing code across a transient status phase transition", async () => {
    using runtime = stubTailnetRuntime();

    await using screen = await render(makeElement(runtime.registry));

    await screen.getByRole("button", { name: "Create pairing code" }).click();
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();

    runtime.registry.set(
      runtime.statusAtom,
      AsyncResult.success({ ...runningStatus, phase: "starting" }),
    );
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).not.toBeInTheDocument();

    runtime.registry.set(runtime.statusAtom, AsyncResult.success(runningStatus));
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();
  });

  it("clears the code automatically after it appears in the snapshot and is then removed", async () => {
    using runtime = stubTailnetRuntime();

    await using screen = await render(
      makeElement(runtime.registry, { activePairingLinkIds: new Set<string>() }),
    );

    await screen.getByRole("button", { name: "Create pairing code" }).click();
    // Stays visible until the snapshot first reflects the new id.
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();

    await screen.rerender(
      makeElement(runtime.registry, { activePairingLinkIds: new Set(["link-1"]) }),
    );
    await expect.element(screen.getByText("Q8RZ-3NWD-5KTC")).toBeVisible();

    await screen.rerender(
      makeElement(runtime.registry, { activePairingLinkIds: new Set<string>() }),
    );
    await expect.element(screen.getByRole("button", { name: "Create pairing code" })).toBeVisible();
    expect(screen.getByText("Q8RZ-3NWD-5KTC").query()).toBeNull();
  });

  it("hides Create pairing code when denied by policy or without write access", async () => {
    using runtime = stubTailnetRuntime();

    {
      await using screen = await render(
        makeElement(runtime.registry, { remoteClientsDenial: "Managed by Example Corp." }),
      );
      await expect.element(screen.getByText("Connected")).toBeVisible();
      expect(screen.getByRole("button", { name: "Create pairing code" }).query()).toBeNull();
    }
    {
      await using screen = await render(makeElement(runtime.registry, { canWriteAccess: false }));
      await expect.element(screen.getByText("Connected")).toBeVisible();
      expect(screen.getByRole("button", { name: "Create pairing code" }).query()).toBeNull();
    }
  });
});
