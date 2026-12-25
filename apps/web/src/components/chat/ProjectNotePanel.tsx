import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import { ProjectNoteEditor } from "./ProjectNoteEditor";
import { createProjectNoteDrafts } from "./projectNoteDrafts";
import { readProjectNote, saveProjectNote, useProjectNoteAccess } from "./projectNoteTransport";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const forProject = createProjectNoteDrafts(readProjectNote, saveProjectNote, globalThis.window);

export function ProjectNotePanel(projectRef: ScopedProjectRef) {
  const access = useProjectNoteAccess(projectRef.environmentId);
  if (!access.canRead) return null;
  return (
    <ProjectNoteContents
      key={scopedProjectKey(projectRef)}
      {...projectRef}
      canWrite={access.canWrite}
    />
  );
}

function ProjectNoteContents({
  environmentId,
  projectId,
  canWrite,
}: ScopedProjectRef & { canWrite: boolean }) {
  const gt = useGT();
  const [draft] = useState(() => forProject({ environmentId, projectId }));
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const failed = state.phase === "loadFailed" || state.phase === "saveFailed";
  return (
    <ThreadDetailsSection
      headingId="thread-details-project-notes-heading"
      title={gt`Project notes`}
      actions={
        state.phase === "pending" || state.phase === "saving" ? (
          <span role="status" className="text-2xs text-muted-foreground">{gt`Saving…`}</span>
        ) : null
      }
    >
      <div data-project-note-body>
        {state.phase === "loading" ? (
          <p role="status" className="px-2.5 text-xs text-muted-foreground">{gt`Loading…`}</p>
        ) : null}
        {state.note ? (
          <ProjectNoteEditor value={state.content} onChange={draft.change} readOnly={!canWrite} />
        ) : null}
        {failed ? (
          <div className="flex flex-wrap items-center justify-between gap-1 px-2.5 text-xs">
            <span role="status" className="text-muted-foreground">
              {state.phase === "loadFailed"
                ? gt`Could not load notes.`
                : gt`Changes haven’t been saved.`}
            </span>
            {state.phase === "loadFailed" || canWrite ? (
              <Button size="micro" variant="ghost" onClick={draft.retry}>{gt`Retry`}</Button>
            ) : null}
          </div>
        ) : null}
        {state.phase === "conflict" && state.note ? (
          <div className="space-y-1.5 px-2.5 pt-2 text-xs">
            <p
              role="status"
              className="text-muted-foreground"
            >{gt`This note was edited elsewhere.`}</p>
            <details>
              <summary className="cursor-pointer text-muted-foreground">{gt`Saved version`}</summary>
              <div
                dir="auto"
                className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap wrap-anywhere"
              >
                {state.note.content || gt`Empty note`}
              </div>
            </details>
            <div className="flex flex-wrap gap-1">
              {canWrite ? (
                <Button
                  size="micro"
                  variant="outline"
                  onClick={draft.keepMyEdits}
                >{gt`Keep my edits`}</Button>
              ) : null}
              <Button size="micro" variant="ghost" onClick={draft.useSavedVersion}>
                {gt`Use saved version`}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
