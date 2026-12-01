import type { ModelSelection } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export interface ProviderModelPickOptions {
  readonly focusComposer?: boolean;
  /** Replaces the options the model would carry over, as a pick from the Sunbringer tab does. */
  readonly modelOptions?: NonNullable<ModelSelection["options"]>;
}

/**
 * The orchestrator agent a thread's composer last picked from the Sunbringer tab, by thread id.
 * A draft keeps its thread id when it is sent, so the pick survives the first message.
 */
export const autoDispatchPickAtom = Atom.family((_threadId: string) =>
  Atom.make<ModelSelection | null>(null).pipe(Atom.keepAlive),
);

/** The picked agent while the composer still shows it and auto dispatch still lists it. */
export function activeAutoDispatchAgent(
  pick: ModelSelection | null,
  agents: ReadonlyArray<ModelSelection>,
  shown: Pick<ModelSelection, "instanceId" | "model">,
): ModelSelection | null {
  if (pick === null || pick.instanceId !== shown.instanceId || pick.model !== shown.model) {
    return null;
  }
  return (
    agents.find((agent) => agent.instanceId === pick.instanceId && agent.model === pick.model) ??
    null
  );
}
