import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

export interface ProviderModelPickOptions {
  readonly focusComposer?: boolean;
  /** Replaces the options the model would carry over, as a pick from the Sunbringer tab does. */
  readonly modelOptions?: NonNullable<ModelSelection["options"]>;
}

type AutoDispatchPick = ModelSelection | null | undefined;

const SavedPick = Schema.fromJsonString(Schema.NullOr(ModelSelection));
const decodeSavedPick = Schema.decodeUnknownOption(SavedPick);
const encodeSavedPick = Schema.encodeSync(SavedPick);
const savedPickKey = (threadId: string) => `sunbringer:auto-dispatch-pick:${threadId}`;

function readSavedPick(threadId: string): AutoDispatchPick {
  try {
    return Option.getOrUndefined(decodeSavedPick(sessionStorage.getItem(savedPickKey(threadId))));
  } catch {
    return undefined;
  }
}

function savePick(threadId: string, pick: AutoDispatchPick): void {
  try {
    if (pick === undefined) sessionStorage.removeItem(savedPickKey(threadId));
    else sessionStorage.setItem(savedPickKey(threadId), encodeSavedPick(pick));
  } catch {
    // Without storage the pick lasts until the page reloads.
  }
}

/**
 * What the composer last picked in this app session, by thread id: an orchestrator agent from the
 * Sunbringer tab, `null` for a model outside auto dispatch, or `undefined` before any pick, when
 * the thread's messages decide. A draft keeps its thread id when it is sent, so the pick survives
 * the first message. Drafts and unsaved message edits outlive a reload, so the pick does too.
 */
export const autoDispatchPickAtom = Atom.family((threadId: string) =>
  Atom.writable<AutoDispatchPick, AutoDispatchPick>(
    () => readSavedPick(threadId),
    (ctx, pick) => {
      savePick(threadId, pick);
      ctx.setSelf(pick);
    },
  ).pipe(Atom.keepAlive),
);
