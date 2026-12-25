import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { ProjectNote } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";
import type { readProjectNote, saveProjectNote } from "./projectNoteTransport";

type Phase = "loading" | "loadFailed" | "ready" | "pending" | "saving" | "saveFailed" | "conflict";

interface NoteState {
  readonly phase: Phase;
  readonly note: ProjectNote | null;
  readonly content: string;
}

const INITIAL: NoteState = { phase: "loading", note: null, content: "" };

const decodeBackup = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ ...ProjectNote.fields, conflict: Schema.Boolean })),
);
const backupKey = (ref: ScopedProjectRef) => `sunbringer:pending-note:${scopedProjectKey(ref)}`;
interface DraftPage {
  readonly sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  addEventListener(event: "pagehide", listener: () => void): void;
}

interface Draft {
  readonly ref: ScopedProjectRef;
  readonly listeners: Set<() => void>;
  state: NoteState;
  timer?: ReturnType<typeof setTimeout>;
}

export function createProjectNoteDrafts(
  read: typeof readProjectNote,
  save: typeof saveProjectNote,
  page?: DraftPage,
) {
  const drafts = new Map<string, Draft>();

  page?.addEventListener("pagehide", () => {
    for (const { ref, state } of drafts.values()) {
      if (state.note === null || state.phase === "ready") continue;
      try {
        page.sessionStorage.setItem(
          backupKey(ref),
          JSON.stringify({
            content: state.content,
            revision: state.note.revision,
            conflict: state.phase === "conflict",
          }),
        );
      } catch {
        // Session storage can be unavailable or full in an embedded browser.
      }
    }
  });

  function readBackup(ref: ScopedProjectRef) {
    try {
      const raw = page?.sessionStorage.getItem(backupKey(ref));
      return raw ? decodeBackup(raw) : null;
    } catch {
      return null;
    }
  }

  function releaseIfSettled(draft: Draft) {
    if (
      draft.listeners.size === 0 &&
      (draft.state.phase === "ready" || draft.state.phase === "loadFailed")
    ) {
      drafts.delete(scopedProjectKey(draft.ref));
    }
  }

  function publish(draft: Draft, state: NoteState) {
    draft.state = state;
    if (state.phase === "ready") {
      try {
        page?.sessionStorage.removeItem(backupKey(draft.ref));
      } catch {
        // A server save can succeed even when tab storage is unavailable.
      }
    }
    releaseIfSettled(draft);
    for (const listener of draft.listeners) listener();
  }

  async function load(draft: Draft) {
    publish(draft, INITIAL);
    try {
      const note = await read(draft.ref.environmentId, draft.ref.projectId);
      const backup = readBackup(draft.ref);
      if (backup && note.content !== backup.content) {
        const conflict = backup.conflict || backup.revision !== note.revision;
        publish(draft, { phase: conflict ? "conflict" : "pending", note, content: backup.content });
        if (!conflict) void persist(draft);
      } else {
        publish(draft, { phase: "ready", note, content: note.content });
      }
    } catch {
      publish(draft, { ...INITIAL, phase: "loadFailed" });
    }
  }

  async function persist(draft: Draft) {
    clearTimeout(draft.timer);
    const { content, note, phase } = draft.state;
    if (!note || phase === "saving") return;
    publish(draft, { phase: "saving", note, content });
    let result;
    try {
      result = await save(draft.ref.environmentId, draft.ref.projectId, content, note.revision);
    } catch {
      publish(draft, { ...draft.state, phase: "saveFailed" });
      return;
    }

    const latest = draft.state.content;
    // A write whose reply was lost can come back as a conflict on retry, already saved.
    if (
      result.status === "conflict" &&
      result.note.content !== content &&
      result.note.content !== latest
    ) {
      publish(draft, { phase: "conflict", note: result.note, content: latest });
    } else if (latest === content || latest === result.note.content) {
      publish(draft, { phase: "ready", note: result.note, content: result.note.content });
    } else {
      publish(draft, { phase: "pending", note: result.note, content: latest });
      void persist(draft);
    }
  }

  return function forProject(ref: ScopedProjectRef) {
    const key = scopedProjectKey(ref);
    return {
      getSnapshot: () => drafts.get(key)?.state ?? INITIAL,
      subscribe(listener: () => void) {
        const existing = drafts.get(key);
        const current = existing ?? { ref, listeners: new Set<() => void>(), state: INITIAL };
        current.listeners.add(listener);
        if (!existing) {
          drafts.set(key, current);
          void load(current);
        }
        return () => {
          if (!current.listeners.delete(listener)) return;
          if (current.listeners.size === 0 && current.state.phase === "pending") {
            void persist(current);
          } else {
            releaseIfSettled(current);
          }
        };
      },
      change(content: string) {
        const draft = drafts.get(key);
        if (!draft?.listeners.size || !draft.state.note || draft.state.content === content) return;
        const { phase } = draft.state;
        if (phase === "saving" || phase === "conflict") {
          publish(draft, { ...draft.state, content });
        } else {
          clearTimeout(draft.timer);
          draft.timer = setTimeout(() => void persist(draft), 500);
          publish(draft, { ...draft.state, phase: "pending", content });
        }
      },
      retry() {
        const draft = drafts.get(key);
        if (!draft) return;
        if (draft.state.phase === "loadFailed") void load(draft);
        if (draft.state.phase === "saveFailed") void persist(draft);
      },
      keepMyEdits() {
        const draft = drafts.get(key);
        if (draft?.state.phase === "conflict") void persist(draft);
      },
      useSavedVersion() {
        const draft = drafts.get(key);
        if (draft?.state.phase !== "conflict" || !draft.state.note) return;
        const { note } = draft.state;
        publish(draft, { phase: "ready", note, content: note.content });
      },
    };
  };
}
