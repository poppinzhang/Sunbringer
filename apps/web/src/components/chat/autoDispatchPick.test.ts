import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../../lib/storage";
import { autoDispatchPickAtom } from "./autoDispatchPick";

const codex: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };

it("keeps an unsent switch to or from auto dispatch across a reload", () => {
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  try {
    const pickAtom = autoDispatchPickAtom("reloaded-thread");
    const afterReload = () => AtomRegistry.make().get(pickAtom);
    expect(afterReload()).toBeUndefined();

    AtomRegistry.make().set(pickAtom, codex);
    expect(afterReload()).toEqual(codex);

    AtomRegistry.make().set(pickAtom, null);
    expect(afterReload()).toBeNull();
    AtomRegistry.make().set(pickAtom, undefined);
    expect(afterReload()).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
